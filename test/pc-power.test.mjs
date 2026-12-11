import assert from 'node:assert/strict';
import test from 'node:test';
import { mergePcSleepSnapshot } from '../lib/pc-power.js';

const NOW = Date.parse('2026-12-12T00:07:00+09:00');
const iso = (ms) => new Date(ms).toISOString();
const sec = (ms) => Math.floor(ms / 1000);

function desktop(over = {}) {
  return {
    available: true,
    ok: true,
    timeoutMinutes: 60,
    sleepDisabled: false,
    sessionState: 'Disc',
    idleSleepAt: iso(NOW - 60_000),
    remainingIdleSec: 0,
    sleepAt: iso(NOW - 60_000),
    remainingSec: 0,
    keepAwakeRunning: false,
    comfyPreventing: false,
    comfyLastActivityAt: null,
    comfyManualUntil: null,
    comfyWindowMinutes: null,
    holdActive: false,
    holdUntil: null,
    requestedUntil: null,
    ...over,
  };
}

test('kisekae の comfy 使用権は OpenCode と表示しない', () => {
  const until = NOW + 120_000;
  const snap = mergePcSleepSnapshot({
    desktop: desktop(),
    leaseKeeper: { holding: true, until: sec(until), at: iso(NOW - 1000) },
    leaseStatus: {
      holder: 'kisekae3',
      kind: 'comfy',
      job: 'generate',
      expires_at: sec(NOW + 180_000),
      last_lease: null,
    },
    nowMs: NOW,
  });
  assert.equal(snap.preventions.length, 1);
  assert.equal(snap.preventions[0].key, 'lease');
  assert.equal(snap.preventions[0].holder, 'kisekae3');
  assert.equal(snap.preventions[0].labelShort, 'ComfyUI（kisekae3）');
  assert.equal(snap.remainingSec, 120);
  assert.equal(snap.remainingIdleSec, 0);
});

test('解放猶予は直前の kisekae 使用権として表示する', () => {
  const until = NOW + 120_000;
  const snap = mergePcSleepSnapshot({
    desktop: desktop(),
    leaseKeeper: { holding: true, until: sec(until), at: iso(NOW - 1000) },
    leaseStatus: {
      holder: null,
      kind: null,
      job: '',
      last_lease: {
        holder: 'kisekae3',
        kind: 'comfy',
        job: 'generate',
        released_at: sec(NOW - 480_000),
        grace_until: sec(until),
      },
    },
    nowMs: NOW,
  });
  assert.equal(snap.preventions[0].state, 'grace');
  assert.equal(snap.preventions[0].holder, 'kisekae3');
  assert.match(snap.preventions[0].label, /解放猶予/);
  assert.doesNotMatch(snap.preventions[0].label, /OpenCode/);
  assert.equal(snap.sleepAt, iso(until));
});

test('strata の OpenCode 使用権だけを OpenCode と表示する', () => {
  const until = NOW + 300_000;
  const snap = mergePcSleepSnapshot({
    desktop: desktop(),
    leaseKeeper: { holding: true, until: sec(until), at: iso(NOW) },
    leaseStatus: {
      holder: '@raspberrypi2/opencode',
      kind: 'strata',
      job: 'telegram-x',
      expires_at: sec(NOW + 180_000),
    },
    nowMs: NOW,
  });
  assert.equal(snap.preventions[0].labelShort, 'Strata（OpenCode）');
});

test('手動延長と生成後の保持を統合し、OS だけの時刻を分ける', () => {
  const manualUntil = NOW + 3_600_000;
  const activity = NOW - 60_000;
  const snap = mergePcSleepSnapshot({
    desktop: desktop({
      keepAwakeRunning: true,
      statusFileFresh: true,
      comfyPreventing: true,
      comfyLastActivityAt: iso(activity),
      comfyWindowMinutes: 5,
      comfyManualUntil: iso(manualUntil),
      requestedUntil: iso(manualUntil),
      holdUntil: iso(manualUntil),
      holdActive: true,
      sleepAt: iso(manualUntil),
      remainingSec: 3600,
    }),
    leaseKeeper: null,
    leaseStatus: null,
    nowMs: NOW,
  });
  assert.deepEqual(snap.preventions.map((item) => item.key), ['manual', 'comfy_post']);
  assert.equal(snap.remainingIdleSec, 0);
  assert.equal(snap.remainingSec, 3600);
  assert.equal(snap.comfyRemainingSec, 3600);
});

test('古い keeper 状態は防止に数えない', () => {
  const snap = mergePcSleepSnapshot({
    desktop: desktop(),
    leaseKeeper: { holding: true, until: sec(NOW + 120_000), at: iso(NOW - 300_000) },
    leaseStatus: {
      holder: 'kisekae3',
      kind: 'comfy',
      job: 'generate',
      expires_at: sec(NOW + 180_000),
    },
    nowMs: NOW,
  });
  assert.equal(snap.preventions.length, 0);
  assert.equal(snap.remainingSec, 0);
});
