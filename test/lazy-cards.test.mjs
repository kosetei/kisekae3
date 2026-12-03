import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const context = { Math, Number, globalThis: {} };
context.globalThis = context;
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(root, 'public/lazy-cards.js'), 'utf8'), context);
const { createLazyCardQueue, DEFAULT_CONCURRENCY, whenCardImageSettled } = context.LazyCards;

test('既定の並列数は 6', () => {
  assert.equal(DEFAULT_CONCURRENCY, 6);
});

test(' enqueue は並列数の分だけすぐ始め、完了した枠から次の順で始める', () => {
  const started = [];
  const dones = [];
  const queue = createLazyCardQueue({
    load: (item, done) => {
      started.push(item);
      dones.push(done);
    },
  });
  queue.enqueue(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']);
  assert.deepEqual(started, ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual({...queue.stats()}, { pending: 4, active: 6, concurrency: 6 });

  dones[5](); // f 完了 → g
  assert.deepEqual(started.slice(6), ['g']);
  dones[0]();
  dones[0](); // 二重完了は無視 (active がマイナスにならない)
  assert.deepEqual(started.slice(7), ['h']);
  assert.deepEqual({...queue.stats()}, { pending: 2, active: 6, concurrency: 6 });

  let guard = 0;
  while (dones.length && guard < 50) {
    guard += 1;
    dones.pop()();
  }
  assert.deepEqual(started, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']);
  assert.deepEqual({...queue.stats()}, { pending: 0, active: 0, concurrency: 6 });
});

test('enqueue 順がダウンロード開始順になる', () => {
  const started = [];
  const queue = createLazyCardQueue({
    concurrency: 2,
    load: (item, done) => {
      started.push(item);
      done();
    },
  });
  queue.enqueue(['z', 'y', 'x']);
  assert.deepEqual(started, ['z', 'y', 'x']);
});

test('完了を呼ばない枠が埋まっている間、待ちは増え続ける', () => {
  let calls = 0;
  const queue = createLazyCardQueue({ concurrency: 3, load: () => { calls += 1; } });
  queue.enqueue([1, 2, 3, 4, 5]);
  queue.enqueue([6, 7]);
  assert.equal(calls, 3);
  assert.deepEqual({...queue.stats()}, { pending: 4, active: 3, concurrency: 3 });
});

test('reset は待ちと枠を忘れる (描き直し後、新しい枠フルで始められる)', () => {
  let calls = 0;
  const dones = [];
  const queue = createLazyCardQueue({ concurrency: 2, load: (item, done) => { calls += 1; dones.push(done); } });
  queue.enqueue([1, 2, 3, 4]);
  assert.deepEqual({...queue.stats()}, { pending: 2, active: 2, concurrency: 2 });
  queue.reset();
  assert.deepEqual({...queue.stats()}, { pending: 0, active: 0, concurrency: 2 });
  dones[0](); // reset 済みの古い完了は枠を壊さない
  assert.equal(queue.stats().active, 0);
  queue.enqueue([5, 6, 7]);
  assert.equal(calls, 4); // 5, 6 が始まる
  assert.deepEqual({...queue.stats()}, { pending: 1, active: 2, concurrency: 2 });
});

test('load が無いときは待機のまま (何も始めない)', () => {
  const queue = createLazyCardQueue();
  queue.enqueue([1, 2]);
  assert.deepEqual({...queue.stats()}, { pending: 2, active: 0, concurrency: DEFAULT_CONCURRENCY });
});

function fakeImage({ complete, naturalWidth } = {}) {
  const image = new EventEmitter();
  image.complete = complete === true;
  image.naturalWidth = naturalWidth || 0;
  image.addEventListener = (event, handler) => image.on(event, handler);
  return image;
}

test('キャッシュ済み（complete）なら load が来なくても done を一度だけ呼ぶ', () => {
  const cached = fakeImage({ complete: true, naturalWidth: 120 });
  let calls = 0;
  whenCardImageSettled(cached, () => { calls += 1; });
  assert.equal(calls, 1);
  cached.emit('load');
  assert.equal(calls, 1);
});

test('キャッシュ済みで壊れていても（complete かつ幅 0）done を一度だけ呼ぶ', () => {
  const broken = fakeImage({ complete: true, naturalWidth: 0 });
  let calls = 0;
  whenCardImageSettled(broken, () => { calls += 1; });
  assert.equal(calls, 1);
  broken.emit('error');
  assert.equal(calls, 1);
});

test('未完了なら load または error で done を一度だけ呼ぶ', () => {
  const pending = fakeImage({ complete: false });
  let calls = 0;
  whenCardImageSettled(pending, () => { calls += 1; });
  assert.equal(calls, 0);
  pending.emit('load');
  pending.emit('load');
  assert.equal(calls, 1);

  const failing = fakeImage({ complete: false });
  whenCardImageSettled(failing, () => { calls += 1; });
  failing.emit('error');
  failing.emit('error');
  assert.equal(calls, 2);
});

test('whenReady を渡しても complete なら即 done し、あとからの load は無視する', () => {
  const cached = fakeImage({ complete: true, naturalWidth: 80 });
  let readyCalls = 0;
  let doneCalls = 0;
  const whenReady = (image, onLoad, onError) => {
    readyCalls += 1;
    image.addEventListener('load', onLoad, { once: true });
    image.addEventListener('error', onError, { once: true });
    if (image.complete && image.naturalWidth) onLoad();
  };
  whenCardImageSettled(cached, () => { doneCalls += 1; }, whenReady);
  assert.equal(readyCalls, 1);
  assert.equal(doneCalls, 1);
  cached.emit('load');
  assert.equal(doneCalls, 1);
});
test('enqueueFront は既存の待ちの前に、渡した順のまま入れる', () => {
  const started = [];
  const dones = [];
  const queue = createLazyCardQueue({
    concurrency: 2,
    load: (item, done) => {
      started.push(item);
      dones.push(done);
    },
  });
  queue.enqueue(['a', 'b', 'c', 'd']);
  assert.deepEqual(started, ['a', 'b']);
  queue.enqueueFront(['x', 'y']);
  assert.deepEqual({...queue.stats()}, { pending: 4, active: 2, concurrency: 2 });
  dones[0]();
  dones[1]();
  assert.deepEqual(started, ['a', 'b', 'x', 'y']);
  dones[2]();
  dones[3]();
  assert.deepEqual(started, ['a', 'b', 'x', 'y', 'c', 'd']);
});

test('待ちが空なら enqueueFront もすぐ枠の分だけ始める', () => {
  const started = [];
  const queue = createLazyCardQueue({
    concurrency: 2,
    load: (item, done) => {
      started.push(item);
      done();
    },
  });
  queue.enqueueFront(['p', 'q', 'r']);
  assert.deepEqual(started, ['p', 'q', 'r']);
});

