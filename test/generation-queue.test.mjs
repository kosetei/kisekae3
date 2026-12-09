import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const context = { Math, Number, Promise, setTimeout, globalThis: {} };
context.globalThis = context;
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(root, 'public/generation-queue.js'), 'utf8'), context);
const { createGenerationQueue } = context.GenerationQueue;

const item = (character, dress, extra = {}) => ({ character, dress, ...extra });
const tick = () => new Promise((resolve) => setImmediate(resolve));

// 手動で完了を指示できる run
function manualRun() {
  const started = [];
  const resolvers = [];
  const run = (it, opts) => new Promise((resolve) => {
    started.push({ item: it, retry: opts.retry });
    resolvers.push(resolve);
  });
  return { run, started, finish: (index, result) => resolvers[index](result) };
}

test('空のときは追加するとすぐ始まり、生成中は待ちに入る', async () => {
  const m = manualRun();
  const q = createGenerationQueue({ run: m.run });
  assert.equal(q.enqueue(item('c1', 'd1')), 'started');
  assert.equal(m.started.length, 1);
  assert.equal(q.enqueue(item('c1', 'd2')), 'queued');
  assert.equal(q.enqueue(item('c2', 'd1')), 'queued');
  assert.equal(m.started.length, 1);
  assert.deepEqual({ ...q.snapshot(), running: undefined }, { running: undefined, retrying: false, pending: 2, paused: false, total: 3 });
  assert.equal(q.statusOf('c1', 'd1'), 'running');
  assert.equal(q.statusOf('c1', 'd2'), 'queued');
  assert.equal(q.statusOf('c2', 'd1'), 'queued');
  assert.equal(q.statusOf('c1', 'd3'), null);
});

test('完了（成功・失敗とも）すると追加した順に次へ進む', async () => {
  const m = manualRun();
  const q = createGenerationQueue({ run: m.run });
  q.enqueue(item('c1', 'a'));
  q.enqueue(item('c1', 'b'));
  q.enqueue(item('c1', 'c'));
  m.finish(0, { ok: true });
  await tick();
  assert.deepEqual(m.started.map((s) => s.item.dress), ['a', 'b']);
  m.finish(1, { ok: false }); // 失敗しても次へ
  await tick();
  assert.deepEqual(m.started.map((s) => s.item.dress), ['a', 'b', 'c']);
  m.finish(2, { ok: true });
  await tick();
  assert.equal(q.snapshot().total, 0);
  assert.equal(q.statusOf('c1', 'c'), null);
});

test('run が例外を投げても止まらず次へ進む', async () => {
  const seen = [];
  const q = createGenerationQueue({
    run: async (it) => {
      seen.push(it.dress);
      if (it.dress === 'a') throw new Error('boom');
      return { ok: true };
    },
  });
  q.enqueue(item('c', 'a'));
  q.enqueue(item('c', 'b'));
  await tick();
  assert.deepEqual(seen, ['a', 'b']);
  assert.equal(q.snapshot().total, 0);
});

test('同じキャラ×服は、待ち中でも生成中でも重ねて入れない', () => {
  const m = manualRun();
  const q = createGenerationQueue({ run: m.run });
  assert.equal(q.enqueue(item('c1', 'd1')), 'started');
  assert.equal(q.enqueue(item('c1', 'd1')), 'duplicate'); // 生成中
  assert.equal(q.enqueue(item('c1', 'd2')), 'queued');
  assert.equal(q.enqueue(item('c1', 'd2', { force: true })), 'duplicate'); // 待ち中（force でも同じ）
  assert.equal(q.enqueue(item('c2', 'd1')), 'queued'); // キャラが違えば別
  assert.equal(q.snapshot().pending, 2);
});

test('enqueueMany は順に追加し、重複は数えるだけ', () => {
  const m = manualRun();
  const q = createGenerationQueue({ run: m.run });
  q.enqueue(item('c', 'a'));
  const result = q.enqueueMany([item('c', 'a'), item('c', 'b'), item('c', 'b'), item('c', 'c'), null, { character: 'c' }]);
  assert.deepEqual({ ...result }, { added: 2, duplicates: 2 });
  assert.equal(q.snapshot().pending, 2);
  assert.deepEqual({ ...q.enqueueMany([]) }, { added: 0, duplicates: 0 });
});

test('空のキューに enqueueMany すると先頭がすぐ始まる', () => {
  const m = manualRun();
  const q = createGenerationQueue({ run: m.run });
  q.enqueueMany([item('c', 'a'), item('c', 'b')]);
  assert.deepEqual(m.started.map((s) => s.item.dress), ['a']);
  assert.equal(q.statusOf('c', 'b'), 'queued');
});

test('不正な項目は入れない', () => {
  const q = createGenerationQueue({ run: async () => ({ ok: true }) });
  assert.equal(q.enqueue(null), 'invalid');
  assert.equal(q.enqueue({ character: 'c' }), 'invalid');
});

test('409 gpu_busy は待ってから 1 回だけやり直し、通ればキューは続く', async () => {
  const calls = [];
  const delays = [];
  let n = 0;
  const q = createGenerationQueue({
    retryDelayMs: 1234,
    delay: async (ms) => { delays.push(ms); },
    run: async (it, opts) => {
      calls.push(`${it.dress}:${opts.retry}`);
      n += 1;
      return n === 1 ? { ok: false, gpuBusy: true } : { ok: true };
    },
  });
  q.enqueue(item('c', 'a'));
  q.enqueue(item('c', 'b'));
  await tick();
  assert.deepEqual(calls, ['a:false', 'a:true', 'b:false']);
  assert.deepEqual(delays, [1234]);
  assert.equal(q.snapshot().total, 0);
});

test('再試行を待つ間は「生成待ち」に見え、キューは捨てない', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let n = 0;
  const q = createGenerationQueue({
    delay: () => gate,
    run: async () => { n += 1; return n === 1 ? { ok: false, gpuBusy: true } : { ok: true }; },
  });
  q.enqueue(item('c', 'a'));
  await tick();
  assert.equal(q.snapshot().retrying, true);
  assert.equal(q.statusOf('c', 'a'), 'queued');
  assert.equal(q.enqueue(item('c', 'a')), 'duplicate');
  release();
  await tick();
  assert.equal(q.snapshot().total, 0);
});

test('再試行でも gpu_busy なら、その項目を先頭に戻して一時停止する（残りも消えない）', async () => {
  const paused = [];
  const calls = [];
  const q = createGenerationQueue({
    delay: async () => {},
    onPause: (it, reason) => paused.push(`${it.dress}:${reason}`),
    run: async (it) => { calls.push(it.dress); return { ok: false, gpuBusy: true }; },
  });
  q.enqueue(item('c', 'a'));
  q.enqueue(item('c', 'b'));
  await tick();
  assert.deepEqual(calls, ['a', 'a']); // b には進まない
  assert.deepEqual(paused, ['a:gpu_busy']);
  assert.deepEqual({ ...q.snapshot(), running: undefined }, { running: undefined, retrying: false, pending: 2, paused: true, total: 2 });
  assert.equal(q.statusOf('c', 'a'), 'queued');
  assert.equal(q.statusOf('c', 'b'), 'queued');
});

test('一時停止中に resume すると先頭から再開する', async () => {
  let ok = false;
  const calls = [];
  const q = createGenerationQueue({
    delay: async () => {},
    run: async (it) => { calls.push(it.dress); return ok ? { ok: true } : { ok: false, gpuBusy: true }; },
  });
  q.enqueue(item('c', 'a'));
  q.enqueue(item('c', 'b'));
  await tick();
  assert.equal(q.snapshot().paused, true);
  ok = true;
  q.resume();
  await tick();
  assert.deepEqual(calls.slice(2), ['a', 'b']);
  assert.deepEqual({ ...q.snapshot(), running: undefined }, { running: undefined, retrying: false, pending: 0, paused: false, total: 0 });
});

test('一時停止中に追加すると再開する', async () => {
  let ok = false;
  const calls = [];
  const q = createGenerationQueue({
    delay: async () => {},
    run: async (it) => { calls.push(it.dress); return ok ? { ok: true } : { ok: false, pause: true }; },
  });
  q.enqueue(item('c', 'a'));
  await tick();
  assert.equal(q.snapshot().paused, true);
  assert.deepEqual(calls, ['a']); // pause は再試行しない
  ok = true;
  assert.equal(q.enqueue(item('c', 'b')), 'queued');
  await tick();
  assert.deepEqual(calls, ['a', 'a', 'b']);
  assert.equal(q.snapshot().total, 0);
});

test('clear は待ちだけを消し、生成中の 1 件は続く', async () => {
  const m = manualRun();
  const q = createGenerationQueue({ run: m.run });
  q.enqueue(item('c', 'a'));
  q.enqueue(item('c', 'b'));
  q.enqueue(item('c', 'c'));
  assert.equal(q.clear(), 2);
  assert.equal(q.statusOf('c', 'a'), 'running');
  assert.equal(q.statusOf('c', 'b'), null);
  m.finish(0, { ok: true });
  await tick();
  assert.equal(m.started.length, 1);
  assert.equal(q.snapshot().total, 0);
  // 消したあとはまた追加できる
  assert.equal(q.enqueue(item('c', 'b')), 'started');
});

test('別キャラの項目も、それぞれのキャラのまま run に渡る（画面を離れても有効）', async () => {
  const m = manualRun();
  const q = createGenerationQueue({ run: m.run });
  q.enqueue(item('c1', 'd', { seed: 1 }));
  q.enqueue(item('c2', 'd', { seed: 2 }));
  m.finish(0, { ok: true });
  await tick();
  assert.deepEqual(m.started.map((s) => [s.item.character, s.item.seed]), [['c1', 1], ['c2', 2]]);
});

test('onChange は状態の変わるたびに呼ばれ、例外を投げても止まらない', async () => {
  const snapshots = [];
  const q = createGenerationQueue({
    onChange: (snap) => { snapshots.push(snap.total); throw new Error('ui'); },
    run: async () => ({ ok: true }),
  });
  q.enqueue(item('c', 'a'));
  await tick();
  assert.ok(snapshots.length >= 2);
  assert.equal(q.snapshot().total, 0);
});
