import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const context = { Math, Number, globalThis: {} };
context.globalThis = context;
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(root, 'public/lazy-cards.js'), 'utf8'), context);
const { createLazyCardQueue, DEFAULT_CONCURRENCY } = context.LazyCards;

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
