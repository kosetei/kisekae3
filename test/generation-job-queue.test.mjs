import assert from 'node:assert/strict';
import test from 'node:test';
import { createGenerationJobQueue } from '../lib/generation-job-queue.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));
const payload = (character, dress, extra = {}) => ({ character, dress, variantId: dress, ...extra });

test('サーバー側キューは順番に実行し、重複は1件にまとめる', async () => {
  const started = [];
  const finishers = [];
  let seq = 0;
  const q = createGenerationJobQueue({
    now: () => 1000 + (++seq),
    id: () => `job-${++seq}`,
    execute: (job, report) => new Promise((resolve) => {
      started.push(job.dress);
      report({ promptId: `prompt-${job.dress}` });
      finishers.push(() => resolve({ status: 'generated', file: `${job.dress}.png` }));
    }),
  });

  const first = q.enqueue(payload('c1', 'd1'));
  assert.equal(first.duplicate, false);
  assert.equal(q.enqueue(payload('c1', 'd1')).duplicate, true);
  q.enqueue(payload('c1', 'd2'));
  q.enqueue(payload('c2', 'd1'));
  await tick();
  assert.deepEqual(started, ['d1']);
  let snap = q.snapshot();
  assert.equal(snap.counts.running, 1);
  assert.equal(snap.counts.queued, 2);
  assert.equal(snap.jobs[0].promptId, 'prompt-d1');

  finishers.shift()();
  await tick();
  assert.deepEqual(started, ['d1', 'd2']);
  finishers.shift()();
  await tick();
  assert.deepEqual(started, ['d1', 'd2', 'd1']);
  finishers.shift()();
  await tick();
  snap = q.snapshot();
  assert.equal(snap.counts.totalActive, 0);
  assert.equal(snap.counts.recent, 3);
  assert.equal(snap.jobs[0].status, 'completed');
});

test('gpu_busy は1回だけ待って再試行し、失敗したら一時停止する', async () => {
  const calls = [];
  let attempts = 0;
  const q = createGenerationJobQueue({
    retryDelayMs: 1,
    delay: async () => {},
    execute: async (job) => {
      calls.push(job.dress);
      attempts += 1;
      const error = new Error('gpu busy');
      error.code = 'gpu_busy';
      throw error;
    },
  });
  q.enqueue(payload('c', 'a'));
  q.enqueue(payload('c', 'b'));
  await tick();
  assert.deepEqual(calls, ['a', 'a']);
  const snap = q.snapshot();
  assert.equal(snap.paused, true);
  assert.equal(snap.pauseReason, 'gpu_busy');
  assert.equal(snap.counts.queued, 2);
  assert.equal(attempts, 2);
});

test('一時停止のあいだも再試行し、GPU が空いたら自动生成を始める', async () => {
  let busy = true;
  const calls = [];
  const q = createGenerationJobQueue({
    retryDelayMs: 1,
    delay: async () => {},
    resumeRetryMs: 10,
    execute: async (job) => {
      calls.push(job.dress);
      if (busy) {
        const error = new Error('gpu busy');
        error.code = 'gpu_busy';
        throw error;
      }
      return { status: 'generated', file: `${job.dress}.png` };
    },
  });
  q.enqueue(payload('c', 'a'));
  q.enqueue(payload('c', 'b'));
  await tick();
  assert.equal(q.snapshot().paused, true);
  assert.deepEqual(calls, ['a', 'a']);
  busy = false;
  await new Promise((resolve) => setTimeout(resolve, 80));
  await tick();
  const snap = q.snapshot();
  assert.equal(snap.paused, false);
  assert.equal(snap.counts.totalActive, 0);
  assert.deepEqual(calls, ['a', 'a', 'a', 'b']);
});

test('忙しいあいだは一時停止を続け、再試行の間隔が空くだけ試す', async () => {
  const calls = [];
  const q = createGenerationJobQueue({
    retryDelayMs: 1,
    delay: async () => {},
    resumeRetryMs: 10,
    execute: async (job) => {
      calls.push(job.dress);
      const error = new Error('gpu busy');
      error.code = 'gpu_busy';
      throw error;
    },
  });
  q.enqueue(payload('c', 'a'));
  await tick();
  assert.equal(q.snapshot().paused, true);
  const before = calls.length;
  await new Promise((resolve) => setTimeout(resolve, 60));
  await tick();
  assert.equal(q.snapshot().paused, true);
  assert.ok(calls.length > before, `再試行が増えない: ${calls.length} <= ${before}`);
});

test('comfy_unavailable は消さずに一時停止し、resume で再開する', async () => {
  let ready = false;
  const calls = [];
  const q = createGenerationJobQueue({
    execute: async (job) => {
      calls.push(job.dress);
      if (!ready) {
        const error = new Error('ComfyUI が応答していません');
        error.code = 'comfy_unavailable';
        throw error;
      }
      return { status: 'generated', file: `${job.dress}.png` };
    },
  });
  q.enqueue(payload('c', 'a'));
  await tick();
  assert.deepEqual(calls, ['a']);
  assert.equal(q.snapshot().paused, true);
  assert.equal(q.snapshot().counts.queued, 1);
  ready = true;
  assert.equal(q.resume(), true);
  await tick();
  assert.deepEqual(calls, ['a', 'a']);
  assert.equal(q.snapshot().counts.totalActive, 0);
});

test('clearPending は生成中の1件を残して待ちだけ取り消す', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const q = createGenerationJobQueue({
    execute: async () => { await gate; return { status: 'generated', file: 'a.png' }; },
  });
  q.enqueue(payload('c', 'a'));
  q.enqueue(payload('c', 'b'));
  q.enqueue(payload('c', 'c'));
  await tick();
  assert.equal(q.clearPending(), 2);
  let snap = q.snapshot();
  assert.equal(snap.counts.running, 1);
  assert.equal(snap.counts.queued, 0);
  release();
  await tick();
  snap = q.snapshot();
  assert.equal(snap.counts.totalActive, 0);
  assert.equal(snap.jobs.filter((job) => job.status === 'cancelled').length, 2);
});

test('通常の失敗はジョブを失敗として次へ進む', async () => {
  const calls = [];
  const q = createGenerationJobQueue({
    execute: async (job) => {
      calls.push(job.dress);
      if (job.dress === 'a') throw new Error('boom');
      return { status: 'generated', file: 'b.png' };
    },
  });
  q.enqueue(payload('c', 'a'));
  q.enqueue(payload('c', 'b'));
  await tick();
  assert.deepEqual(calls, ['a', 'b']);
  const snap = q.snapshot();
  assert.equal(snap.counts.totalActive, 0);
  assert.equal(snap.jobs.some((job) => job.dress === 'a' && job.status === 'failed' && job.error.message === 'boom'), true);
});
