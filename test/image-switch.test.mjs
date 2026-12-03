import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'public/image-switch.js'), 'utf8');
const context = { globalThis: {}, URL };
context.globalThis = context;
vm.createContext(context);
vm.runInContext(source, context);
const { imageUrlKey, sameResourceUrl, whenImageReady } = context.ImageSwitch;

function fakeImage({ complete, naturalWidth } = {}) {
  const image = new EventEmitter();
  image.complete = complete === true;
  image.naturalWidth = naturalWidth || 0;
  image.addEventListener = (event, handler) => image.on(event, handler);
  return image;
}

test('同じ画像は ?v= や絶対 URL が違っても同一とみなす', () => {
  assert.equal(imageUrlKey('/store/generated/chara1/d1.png?v=11f0-ff'), '/store/generated/chara1/d1.png');
  assert.equal(
    imageUrlKey('http://192.168.0.8:8080/thumb/generated/chara1/d1.png?v=abc'),
    '/thumb/generated/chara1/d1.png',
  );
  assert.equal(sameResourceUrl('/store/a.png?v=1', '/store/a.png?v=2'), true);
  assert.equal(sameResourceUrl('/store/a.png', '/store/a.png?v=11f0-ff'), true);
  assert.equal(
    sameResourceUrl('/thumb/a.png?v=1', 'http://example.test/thumb/a.png?v=2'),
    true,
  );
  assert.equal(sameResourceUrl('/store/a.png?v=1', '/store/b.png?v=1'), false);
  assert.equal(sameResourceUrl('/store/a.png?v=1', '/thumb/a.png?v=1'), false);
  assert.equal(sameResourceUrl('', '/store/a.png'), false);
  assert.equal(sameResourceUrl(null, '/store/a.png'), false);
});

test('キャッシュ済み（complete）なら load が来なくても進む。二重には呼ばない', () => {
  const cached = fakeImage({ complete: true, naturalWidth: 120 });
  let loads = 0;
  let errors = 0;
  whenImageReady(cached, () => { loads += 1; }, () => { errors += 1; });
  assert.equal(loads, 1);
  assert.equal(errors, 0);
  cached.emit('load');
  assert.equal(loads, 1);

  const pending = fakeImage({ complete: false, naturalWidth: 0 });
  whenImageReady(pending, () => { loads += 1; }, () => { errors += 1; });
  assert.equal(loads, 1);
  pending.emit('load');
  assert.equal(loads, 2);
  assert.equal(errors, 0);
});

test('未キャッシュでエラーになったら onError を一度だけ呼ぶ', () => {
  const broken = fakeImage({ complete: false, naturalWidth: 0 });
  let loads = 0;
  let errors = 0;
  whenImageReady(broken, () => { loads += 1; }, () => { errors += 1; });
  assert.equal(loads, 0);
  assert.equal(errors, 0);
  broken.emit('error');
  broken.emit('error');
  assert.equal(loads, 0);
  assert.equal(errors, 1);
});

const { STAGE_PROGRESSIVE_WAIT_MS, createStageSwitchPlan } = context.ImageSwitch;

function fakeClock() {
  let now = 0;
  const timers = new Map();
  let nextId = 1;
  return {
    now: () => now,
    setTimeoutFn(fn, delay) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { fn, at: now + delay });
      return id;
    },
    clearTimeoutFn(id) {
      timers.delete(id);
    },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.fn();
        }
      }
    },
    pending() {
      return timers.size;
    },
  };
}

function recordPlan(clock, alreadyReady) {
  const events = [];
  const plan = createStageSwitchPlan({
    alreadyReady,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    onFade: () => events.push('fade'),
    onProgressive: () => events.push('progressive'),
    onLoadedWhileProgressive: () => events.push('loaded-progressive'),
    onError: (from) => events.push(`error:${from}`),
  });
  return { plan, events };
}

test('待ち時間の既定は 1 秒', () => {
  assert.equal(STAGE_PROGRESSIVE_WAIT_MS, 1000);
});

test('キャッシュ済み（alreadyReady）なら待たずにフェードし、タイマーは動かない', () => {
  const clock = fakeClock();
  const { plan, events } = recordPlan(clock, true);
  assert.equal(plan.getState(), 'fading');
  assert.deepEqual(events, ['fade']);
  assert.equal(clock.pending(), 0);
  clock.advance(2000);
  plan.notifyReady();
  assert.deepEqual(events, ['fade']);
  assert.equal(plan.getState(), 'fading');
});

test('1 秒以内に ready ならフェードし、その後のタイムアウトは無視する', () => {
  const clock = fakeClock();
  const { plan, events } = recordPlan(clock, false);
  assert.equal(plan.getState(), 'waiting');
  assert.deepEqual(events, []);
  clock.advance(999);
  assert.deepEqual(events, []);
  plan.notifyReady();
  assert.equal(plan.getState(), 'fading');
  assert.deepEqual(events, ['fade']);
  clock.advance(1000);
  plan.notifyReady();
  assert.deepEqual(events, ['fade']);
  assert.equal(clock.pending(), 0);
});

test('1 秒経っても未完了なら途中表示し、あとから ready なら古い層を外すだけ', () => {
  const clock = fakeClock();
  const { plan, events } = recordPlan(clock, false);
  clock.advance(1000);
  assert.equal(plan.getState(), 'progressive');
  assert.deepEqual(events, ['progressive']);
  plan.notifyReady();
  assert.equal(plan.getState(), 'done');
  assert.deepEqual(events, ['progressive', 'loaded-progressive']);
});

test('待ち中のエラーはフェードも途中表示もせず、失敗にする', () => {
  const clock = fakeClock();
  const { plan, events } = recordPlan(clock, false);
  plan.notifyError();
  assert.equal(plan.getState(), 'failed');
  assert.deepEqual(events, ['error:waiting']);
  clock.advance(1000);
  plan.notifyReady();
  plan.notifyError();
  assert.deepEqual(events, ['error:waiting']);
  assert.equal(clock.pending(), 0);
});

test('途中表示のあとのエラーは error:progressive を一度だけ出す', () => {
  const clock = fakeClock();
  const { plan, events } = recordPlan(clock, false);
  clock.advance(1000);
  plan.notifyError();
  plan.notifyError();
  assert.equal(plan.getState(), 'failed');
  assert.deepEqual(events, ['progressive', 'error:progressive']);
});

test('待ち中にキャンセルしたら、タイムアウトも ready も無視する', () => {
  const clock = fakeClock();
  const { plan, events } = recordPlan(clock, false);
  plan.cancel();
  assert.equal(plan.getState(), 'cancelled');
  clock.advance(2000);
  plan.notifyReady();
  plan.notifyError();
  assert.deepEqual(events, []);
  assert.equal(clock.pending(), 0);
});

test('途中表示のあとにキャンセルしたら、あとからの ready は無視する', () => {
  const clock = fakeClock();
  const { plan, events } = recordPlan(clock, false);
  clock.advance(1000);
  plan.cancel();
  plan.notifyReady();
  assert.equal(plan.getState(), 'cancelled');
  assert.deepEqual(events, ['progressive']);
});
