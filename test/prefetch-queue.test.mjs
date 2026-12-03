import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const context = {
  Map, Set, Promise, Math, Number, String, Object, Array, Boolean,
  setTimeout, clearTimeout,
  globalThis: {},
};
context.globalThis = context;
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(root, 'public/prefetch-queue.js'), 'utf8'), context);
const Queue = context.PrefetchQueue;

// ダウンロード開始順を記録する偽 Image（src 代入 = ダウンロード開始 に見なす）
function createFakeFactory() {
  const started = [];
  const create = () => {
    const listeners = { load: [], error: [] };
    const fake = {
      complete: false,
      naturalWidth: 0,
      addEventListener(type, fn) {
        listeners[type].push(fn);
      },
      fireLoad() {
        this.complete = true;
        this.naturalWidth = 8;
        listeners.load.forEach((fn) => fn());
      },
      fireError() {
        listeners.error.forEach((fn) => fn());
      },
    };
    let assigned = '';
    Object.defineProperty(fake, 'src', {
      get: () => assigned,
      set: (value) => {
        assigned = value;
        started.push(fake);
      },
    });
    return fake;
  };
  return { started, create };
}

function createQueue(concurrency, extra = {}) {
  const factory = createFakeFactory();
  const queue = Queue.createPrefetchQueue({
    concurrency,
    createImage: factory.create,
    trackTimeoutMs: 30,
    activeTimeoutMs: 3000,
    ...extra,
  });
  return { queue, factory };
}

const urlsOf = (images) => images.map((img) => img.src);

test('connection から並列数を決める（4G→4, 3G→2, 2G→1）', () => {
  assert.equal(Queue.concurrencyFromConnection({ effectiveType: '4g' }), 4);
  assert.equal(Queue.concurrencyFromConnection({ effectiveType: '3g' }), 2);
  assert.equal(Queue.concurrencyFromConnection({ effectiveType: '2g' }), 1);
  assert.equal(Queue.concurrencyFromConnection({ effectiveType: 'slow-2g' }), 1);
  assert.equal(Queue.concurrencyFromConnection({ effectiveType: '4g', saveData: true }), 1);
  // effectiveType が無くても downlink (Mbps) で決める
  assert.equal(Queue.concurrencyFromConnection({ downlink: 0.2 }), 1);
  assert.equal(Queue.concurrencyFromConnection({ downlink: 1.0 }), 2);
  assert.equal(Queue.concurrencyFromConnection({ downlink: 10 }), 4);
  assert.equal(Queue.concurrencyFromConnection(null), null);
  assert.equal(Queue.concurrencyFromConnection({}), null);
});

test('ダウンロードサンプルからスループットを推定して並列数に換算する', () => {
  const estimator = Queue.createThroughputEstimator();
  assert.equal(estimator.bytesPerSecond(), null);
  assert.equal(estimator.concurrency(), null);
  // 300KB/s 前後 → 2 枠
  assert.equal(estimator.addSample({ bytes: 300000, durationMs: 1000 }), true);
  assert.equal(estimator.concurrency(), 2);
  // 中央値で判定（一時的な高速・低速に引っ張られない）
  estimator.addSample({ bytes: 5000000, durationMs: 1000 });
  estimator.addSample({ bytes: 100000, durationMs: 1000 });
  assert.equal(estimator.bytesPerSecond(), 300000);
  assert.equal(estimator.concurrency(), 2);
  // 1MB/s 以上なら 4 枠、250KB/s 未満なら 1 枠
  assert.equal(Queue.concurrencyFromThroughput(2000000), 4);
  assert.equal(Queue.concurrencyFromThroughput(100000), 1);
  // 無効なサンプルは入れない
  assert.equal(estimator.addSample({ bytes: 0, durationMs: 100 }), false);
  assert.equal(estimator.addSample({ bytes: 100, durationMs: 0 }), false);
  assert.equal(estimator.addSample(), false);
  // 古いサンプルは window 幅で押し出す
  const small = Queue.createThroughputEstimator({ maxSamples: 3 });
  small.addSample({ bytes: 1000000, durationMs: 1000 });
  small.addSample({ bytes: 100, durationMs: 1000 });
  small.addSample({ bytes: 100, durationMs: 1000 });
  small.addSample({ bytes: 100, durationMs: 1000 });
  assert.equal(small.sampleCount(), 3);
  assert.notEqual(small.bytesPerSecond(), 1000000);
});

test('1 枠では画像を上から 1 枚ずつ順番にダウンロードする', async () => {
  const { queue, factory } = createQueue(1);
  queue.request('/thumb/a.png');
  queue.request('/thumb/b.png');
  queue.request('/thumb/c.png');
  assert.deepEqual(urlsOf(factory.started), ['/thumb/a.png']);
  factory.started[0].fireLoad();
  assert.deepEqual(urlsOf(factory.started), ['/thumb/a.png', '/thumb/b.png']);
  factory.started[1].fireLoad();
  assert.deepEqual(urlsOf(factory.started), ['/thumb/a.png', '/thumb/b.png', '/thumb/c.png']);
  factory.started[2].fireLoad();
  assert.equal(queue.stats().active, 0);
  assert.equal(queue.stats().queued, 0);
});

test('枠が 2 つなら 2 枚並列、同一優先度は FIFO で上から', async () => {
  const { queue, factory } = createQueue(2);
  queue.request('/thumb/1.png');
  queue.request('/thumb/2.png');
  queue.request('/thumb/3.png');
  assert.deepEqual(urlsOf(factory.started), ['/thumb/1.png', '/thumb/2.png']);
  factory.started[0].fireLoad();
  assert.deepEqual(urlsOf(factory.started), ['/thumb/1.png', '/thumb/2.png', '/thumb/3.png']);
  factory.started[1].fireLoad();
  factory.started[2].fireLoad();
});

test('今表示する画像 (now) はキューを追い越して最も先に始める', async () => {
  const { queue, factory } = createQueue(1);
  queue.request('/thumb/soon1.png');
  queue.request('/thumb/soon2.png');
  queue.request('/thumb/next-main.png', { priority: 'now' });
  assert.deepEqual(urlsOf(factory.started), ['/thumb/soon1.png']);
  factory.started[0].fireLoad();
  assert.deepEqual(urlsOf(factory.started), ['/thumb/soon1.png', '/thumb/next-main.png']);
  factory.started[1].fireLoad();
});

test('先読み (later) は表示画像用に 1 枠以上残して始める', async () => {
  const { queue, factory } = createQueue(2);
  queue.request('/store/main.png', { priority: 'now' });
  queue.request('/store/next1.png', { priority: 'later' });
  queue.request('/store/next2.png', { priority: 'later' });
  // main と next1 まで。next2 は 1 枠を空けて待機
  assert.deepEqual(urlsOf(factory.started), ['/store/main.png', '/store/next1.png']);
  factory.started[0].fireLoad();
  assert.deepEqual(urlsOf(factory.started), ['/store/main.png', '/store/next1.png']);
  // 先読みが 1 枚走っていても、次のメイン画像は待たずに始められる
  queue.request('/store/main2.png', { priority: 'now' });
  assert.deepEqual(urlsOf(factory.started), ['/store/main.png', '/store/next1.png', '/store/main2.png']);
  factory.started[1].fireLoad();
  factory.started[2].fireLoad();
  assert.deepEqual(urlsOf(factory.started), [
    '/store/main.png', '/store/next1.png', '/store/main2.png', '/store/next2.png',
  ]);
  factory.started[3].fireLoad();
});

test('1 枠の遅い回線では先読み自体を行わない', async () => {
  const { queue, factory } = createQueue(1);
  const result = await queue.request('/store/next.png', { priority: 'later' });
  assert.equal(result, false);
  assert.equal(factory.started.length, 0);
  // 表示画像は普通に 1 枚ずつ走る
  const main = queue.request('/store/main.png', { priority: 'now' });
  assert.equal(factory.started.length, 1);
  factory.started[0].fireLoad();
  assert.equal(await main, true);
});

test('ダウンロード済み URL は再ダウンロードせず src 代入だけ', async () => {
  const { queue, factory } = createQueue(2);
  const first = queue.request('/thumb/a.png');
  factory.started[0].fireLoad();
  assert.equal(await first, true);
  assert.equal(queue.isCompleted('/thumb/a.png'), true);
  const img = { };
  await queue.request('/thumb/a.png', { img });
  assert.equal(img.src, '/thumb/a.png');
  assert.equal(factory.started.length, 1);
});

test('同じ URL の重複要求は 1 回のダウンロードにまとまる', async () => {
  const { queue, factory } = createQueue(2);
  const a = queue.request('/thumb/a.png');
  const b = queue.request('/thumb/a.png');
  const later = queue.request('/thumb/a.png', { priority: 'later' });
  assert.equal(factory.started.length, 1);
  factory.started[0].fireLoad();
  assert.equal(await a, true);
  assert.equal(await b, true);
  assert.equal(await later, true);
  assert.equal(factory.started.length, 1);
});

test('キュー待機中の先読みは、今選ぶと本線に繰り上がり予約枠ですぐ始められる', async () => {
  const { queue, factory } = createQueue(2);
  queue.request('/store/main.png', { priority: 'now' });
  queue.request('/store/next1.png', { priority: 'later', tag: 'neighbor' });
  queue.request('/store/next2.png', { priority: 'later', tag: 'neighbor' });
  // main 完了直後は先読み 1 枠が予約枠として空いたまま（next2 は待機）
  factory.started[0].fireLoad();
  assert.equal(factory.started.length, 2);
  // next2 を今選んだ → 先読みから本線へ繰り上がり、next1 を待たずに開始する
  const img = { };
  const selected = queue.request('/store/next2.png', { priority: 'now', tag: 'stage', img });
  assert.equal(img.src, '/store/next2.png');
  assert.equal(factory.started.length, 2); // img 代入なので偽 Image は増えない
  queue.settleActive('/store/next2.png', true);
  assert.equal(await selected, true);
  factory.started[1].fireLoad();
});

test('cancelPending は待機中の要求を取り消し、ダウンロード中は止めない', async () => {
  const { queue, factory } = createQueue(1);
  queue.request('/a.png', { tag: 'card' });
  queue.request('/b.png', { tag: 'card' });
  queue.request('/c.png', { tag: 'card' });
  const cancelled = queue.cancelPending({ tag: 'card' });
  assert.equal(cancelled, 2); // 1 枚目はダウンロード中
  assert.equal(queue.stats().queued, 0);
  assert.equal(factory.started.length, 1);
  factory.started[0].fireLoad();
});

test('track は ブラウザー開始のダウンロードを枠として押さえ、finish で解き放つ', async () => {
  const { queue, factory } = createQueue(2);
  const handle = queue.track('/store/mounted.png', { tag: 'stage-mounted' });
  queue.request('/store/main.png', { priority: 'now' });
  queue.request('/store/next1.png', { priority: 'later' });
  queue.request('/store/next2.png', { priority: 'later' });
  // track と本線が 2 枠を埋めている間、先読みは開始できない
  assert.deepEqual(urlsOf(factory.started), ['/store/main.png']);
  handle.finish();
  assert.equal(queue.isCompleted('/store/mounted.png'), true);
  // 解いた枠で先読みが始まる（表示用に 1 枠残すので next2 は待機）
  assert.deepEqual(urlsOf(factory.started), ['/store/main.png', '/store/next1.png']);
  factory.started[0].fireLoad();
  factory.started[1].fireLoad();
  // 先読みが空いて初めて next2 が出てくる
  assert.deepEqual(urlsOf(factory.started).slice(2), ['/store/next2.png']);
  factory.started[2].fireLoad();
});

test('track はタイムアウトでも解かれ、安全に失敗扱いになる', async () => {
  const { queue, factory } = createQueue(1);
  const main = queue.track('/store/stalled.png');
  queue.request('/store/main.png', { priority: 'now' });
  assert.equal(factory.started.length, 0); // track が 1 枠を塞いでいて待機
  await sleep(60); // trackTimeoutMs 30
  main.finish(); // 解けた後でも安全（完了扱いにはしない）
  assert.equal(factory.started.length, 1); // 解かれた枠で本線が動き出す
  assert.equal(queue.isCompleted('/store/stalled.png'), false);
  factory.started[0].fireLoad();
});

test('ダウンロードが完了しないまま放置されても安全タイムアウトで枠が戻る', async () => {
  const { queue, factory } = createQueue(1, { activeTimeoutMs: 40 });
  queue.request('/thumb/stuck.png');
  queue.request('/thumb/next.png');
  assert.equal(factory.started.length, 1);
  await sleep(80);
  assert.equal(factory.started.length, 2); // 詰まった 1 枚を諦めて次へ
  factory.started[1].fireLoad();
  assert.equal(queue.isCompleted('/thumb/next.png'), true);
  assert.equal(queue.isCompleted('/thumb/stuck.png'), false);
});

test('失敗した画像は完了扱いにならず、次回もう一度ダウンロードされる', async () => {
  const { queue, factory } = createQueue(1);
  const first = queue.request('/thumb/a.png');
  factory.started[0].fireError();
  assert.equal(await first, false);
  assert.equal(queue.isCompleted('/thumb/a.png'), false);
  const img = { };
  const retry = queue.request('/thumb/a.png', { img });
  assert.equal(img.src, '/thumb/a.png');
  queue.settleActive('/thumb/a.png', true);
  assert.equal(await retry, true);
  assert.equal(factory.started.length, 1);
});

test('実測スループット関数でも並列数を再計算する（回線が速くなったら枠が増える）', async () => {
  let estimated = 1;
  const factory = createFakeFactory();
  const queue = Queue.createPrefetchQueue({
    concurrency: () => estimated,
    createImage: factory.create,
    activeTimeoutMs: 3000,
  });
  queue.request('/thumb/1.png');
  queue.request('/thumb/2.png');
  assert.equal(factory.started.length, 1);
  estimated = 4;
  queue.refresh();
  assert.equal(factory.started.length, 2);
  factory.started[0].fireLoad();
  factory.started[1].fireLoad();
});

test('settleActive は ダウンロード中の枠を離し、完了扱いにはしない', async () => {
  const { queue, factory } = createQueue(1);
  queue.request('/thumb/a.png');
  queue.settleActive('/thumb/a.png', false); // 画面から外れて取りやめた想定
  assert.equal(factory.started.length, 1);
  assert.equal(queue.stats().active, 0);
  queue.request('/thumb/b.png');
  assert.equal(factory.started[1].src, '/thumb/b.png');
  assert.equal(queue.isCompleted('/thumb/a.png'), false);
  factory.started[1].fireLoad();
});

test('並列ダウンロードのサンプルは重複数で補正して回線容量を推定する', () => {
  const estimator = Queue.createThroughputEstimator();
  estimator.addSample({ bytes: 150000, durationMs: 1000, startMs: 0, endMs: 1000 });
  assert.equal(estimator.concurrency(), 1); // 単独の実測 150KB/s では 1 枠
  estimator.addSample({ bytes: 150000, durationMs: 1000, startMs: 100, endMs: 1100 });
  assert.equal(estimator.bytesPerSecond(), 300000); // 2 枚並列の実測は合計 300KB/s として見る
  assert.equal(estimator.concurrency(), 2);
  // 重複しないダウンロードは補正されない
  estimator.addSample({ bytes: 150000, durationMs: 1000, startMs: 3000, endMs: 4000 });
  assert.equal(estimator.bytesPerSecond(), 150000); // [150000, 300000, 150000] の中央値
});

test('待機中のマージ要求はダウンロード開始時にすべての画像へ src を代入する', async () => {
  const { queue, factory } = createQueue(1);
  queue.request('/thumb/busy.png'); // 1 枠を埋めて次の要求を待機させる
  const cardImg = {};
  const slideshowImg = {};
  const card = queue.request('/thumb/a.png', { img: cardImg, tag: 'card' });
  const slideshow = queue.request('/thumb/a.png', { img: slideshowImg, tag: 'slideshow' });
  assert.equal(cardImg.src, undefined); // まだ待機中
  factory.started[0].fireLoad();
  assert.equal(cardImg.src, '/thumb/a.png');
  assert.equal(slideshowImg.src, '/thumb/a.png'); // マージされた側の画像も取り残さない
  cardImg.onload(); // 監視している画像の load を伝える
  assert.equal(await card, true);
  assert.equal(await slideshow, true);
  assert.equal(factory.started.length, 1); // ダウンロードは 1 回だけ
});

test('マージされた待機要求はどちらのタグでも取り消せる', () => {
  const { queue, factory } = createQueue(1);
  queue.request('/thumb/busy.png');
  queue.request('/thumb/a.png', { tag: 'card' });
  queue.request('/thumb/a.png', { tag: 'slideshow' });
  assert.equal(queue.stats().queued, 1); // 同じ URL は 1 件の待機にまとまる
  assert.equal(queue.cancelPending({ tag: 'slideshow' }), 1);
  assert.equal(queue.stats().queued, 0);
  factory.started[0].fireLoad();
});
