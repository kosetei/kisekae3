import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const context = { Map, Set, Promise, Math, Date, setTimeout, clearTimeout, URL, globalThis: {} };
context.globalThis = context;
vm.createContext(context);
for (const file of ['public/image-switch.js', 'public/character-slideshow.js']) {
  vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context);
}
const Slideshow = context.CharacterSlideshow;

const character = {
  id: 'chara1',
  iconUrl: '/store/characters/chara1.png',
  generated: {
    d1: [
      { url: '/store/generated/chara1/d1.png' },
      { url: '/store/generated/chara1/d1__v2.png' },
    ],
    d2: [{ url: '/store/generated/chara1/d2.png' }],
    d3: [],
  },
};

const urlsOf = (value) => Array.from(Slideshow.imageUrlsForCharacter(value));

test('キャラの画像 URL を重複なく集める', () => {
  assert.deepEqual(urlsOf(character), [
    '/thumb/characters/chara1.png',
    '/thumb/generated/chara1/d1.png',
    '/thumb/generated/chara1/d1__v2.png',
    '/thumb/generated/chara1/d2.png',
  ]);
  assert.deepEqual(urlsOf({ id: 'empty' }), []);
  assert.deepEqual(urlsOf(null), []);
  assert.deepEqual(urlsOf({
    iconUrl: '/store/characters/chara1.png',
    generated: { d1: [{ url: '/store/characters/chara1.png' }] },
  }), ['/thumb/characters/chara1.png']);
  assert.equal(Slideshow.listDisplayUrl('/store/generated/chara1/d1.png'), '/thumb/generated/chara1/d1.png');
  assert.equal(Slideshow.listDisplayUrl('/store/characters/chara1.png'), '/thumb/characters/chara1.png');
  assert.equal(Slideshow.listDisplayUrl('https://example.test/x.png'), 'https://example.test/x.png');
  assert.equal(Slideshow.listDisplayUrl('/store/characters/chara1.png?v=11f0-ff'), '/thumb/characters/chara1.png?v=11f0-ff');
  // キャラ画面のメイン画像は /display/ の 2 段目
  assert.equal(Slideshow.stageDisplayUrl('/store/generated/chara1/d1.png'), '/display/generated/chara1/d1.png');
  assert.equal(Slideshow.stageDisplayUrl('/store/characters/chara1.png?v=11f0-ff'), '/display/characters/chara1.png?v=11f0-ff');
  assert.equal(Slideshow.stageDisplayUrl('https://example.test/x.png'), 'https://example.test/x.png');
  assert.equal(Slideshow.stageDisplayUrl(null), null);
});

test('次の画像は今と違うものを選ぶ', () => {
  const urls = Slideshow.imageUrlsForCharacter(character);
  assert.equal(Slideshow.pickNextUrl(urls, urls[0], () => 0), urls[1]);
  assert.equal(Slideshow.pickNextUrl(urls, urls[0], () => 0.999), urls[urls.length - 1]);
  assert.equal(Slideshow.pickNextUrl(['only'], 'only'), null);
  assert.equal(Slideshow.pickNextUrl([], 'x'), null);
  // 今の URL が一覧になくても、どれかを返す
  assert.equal(Slideshow.pickNextUrl(['a', 'b'], 'missing', () => 0), 'a');
  // 今の src に ?v= が無くても（または絶対 URL でも）、同じファイルは選ばない
  const versioned = [
    '/thumb/characters/chara1.png?v=11f0-ff',
    '/thumb/generated/chara1/d1.png?v=22ab-10',
  ];
  assert.equal(Slideshow.pickNextUrl(versioned, '/thumb/characters/chara1.png', () => 0), versioned[1]);
  assert.equal(
    Slideshow.pickNextUrl(versioned, 'http://example.test/thumb/characters/chara1.png?v=old', () => 0),
    versioned[1],
  );
});

test('クールダウン中のカードは選ばない', () => {
  const last = new Map([['a', 1000], ['b', 100], ['c', 0]]);
  const urlsById = new Map([
    ['a', ['1', '2']],
    ['b', ['1', '2']],
    ['c', ['1']],
    ['d', ['1', '2']],
  ]);
  assert.deepEqual(
    Array.from(Slideshow.eligibleIds(['a', 'b', 'c', 'd'], {
      now: 1000 + 20000 - 1,
      lastSwitchedAt: last,
      urlsById,
    })),
    ['b', 'd'],
  );
  assert.deepEqual(
    Array.from(Slideshow.eligibleIds(['a', 'b', 'd'], {
      now: 1000 + 20000,
      lastSwitchedAt: last,
      urlsById,
    })),
    ['a', 'b', 'd'],
  );
  assert.deepEqual(
    Array.from(Slideshow.eligibleIds(['a', 'd'], {
      now: 30_000,
      lastSwitchedAt: last,
      urlsById,
      busyIds: new Set(['d']),
    })),
    ['a'],
  );
  assert.equal(Slideshow.isOnCooldown(1000, 15000, 20000), true);
  assert.equal(Slideshow.isOnCooldown(1000, 21000, 20000), false);
  assert.equal(Slideshow.isOnCooldown(undefined, 21000, 20000), false);
  assert.equal(Slideshow.pickId(['a', 'b', 'c'], () => 0), 'a');
  assert.equal(Slideshow.pickId(['a', 'b', 'c'], () => 0.999), 'c');
  assert.equal(Slideshow.pickId([]), null);
});

test('回線と表示状態で間隔と実行可否を決める', () => {
  assert.equal(Slideshow.slideshowDelayMs(null), 5000);
  assert.equal(Slideshow.slideshowDelayMs({}), 5000);
  assert.equal(Slideshow.slideshowDelayMs({ effectiveType: '4g' }), 5000);
  assert.equal(Slideshow.slideshowDelayMs({ effectiveType: '3g' }), 15000);
  assert.equal(Slideshow.slideshowDelayMs({ effectiveType: '2g' }), null);
  assert.equal(Slideshow.slideshowDelayMs({ effectiveType: 'slow-2g' }), null);
  assert.equal(Slideshow.slideshowDelayMs({ saveData: true, effectiveType: '4g' }), null);

  assert.equal(Slideshow.shouldTick({ enabled: true, hidden: false, delayMs: 1000 }), true);
  assert.equal(Slideshow.shouldTick({ enabled: false, hidden: false, delayMs: 1000 }), false);
  assert.equal(Slideshow.shouldTick({ enabled: true, hidden: true, delayMs: 1000 }), false);
  assert.equal(Slideshow.shouldTick({ enabled: true, hidden: false, delayMs: null }), false);
  assert.equal(Slideshow.pausedReason({ enabled: false, hidden: false, delayMs: 1000 }), 'off');
  assert.equal(Slideshow.pausedReason({ enabled: true, hidden: true, delayMs: 1000 }), 'hidden');
  assert.equal(Slideshow.pausedReason({ enabled: true, hidden: false, delayMs: null }), 'network');
  assert.equal(Slideshow.pausedReason({ enabled: true, hidden: false, delayMs: 1000 }), null);
});

test('ON/OFF は localStorage に保存し、未設定なら動きの抑制を見る', () => {
  const store = new Map();
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, value),
  };
  assert.equal(Slideshow.loadEnabled(storage), true);
  assert.equal(Slideshow.loadEnabled(storage, { reducedMotion: true }), false);
  Slideshow.saveEnabled(storage, false);
  assert.equal(store.get(Slideshow.STORAGE_KEY), 'off');
  assert.equal(Slideshow.loadEnabled(storage, { reducedMotion: true }), false);
  Slideshow.saveEnabled(storage, true);
  assert.equal(Slideshow.loadEnabled(storage, { reducedMotion: true }), true);
});

test('スケジューラは見えるカードを 1 枚ずつ切り替え、隠れたら止める', async () => {
  const scheduled = [];
  let now = 10_000;
  let hidden = false;
  let enabled = true;
  let connection = { effectiveType: '4g' };
  const current = new Map([['a', '/a1'], ['b', '/b1'], ['c', '/c1']]);
  const urls = new Map([
    ['a', ['/a1', '/a2']],
    ['b', ['/b1', '/b2']],
    ['c', ['/c1']],
  ]);
  const switched = [];
  const slideshow = Slideshow.createSlideshow({
    now: () => now,
    random: () => 0,
    cooldownMs: 20000,
    getConnection: () => connection,
    isHidden: () => hidden,
    isEnabled: () => enabled,
    getVisibleIds: () => ['a', 'b', 'c'],
    getUrls: (id) => urls.get(id) || [],
    getCurrentUrl: (id) => current.get(id),
    switchTo: (id, url) => {
      switched.push([id, url]);
      current.set(id, url);
    },
    schedule: (fn, ms) => {
      scheduled.push({ fn, ms });
      return scheduled.length;
    },
    clearSchedule: () => {},
  });

  slideshow.start();
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 5000);

  scheduled[0].fn();
  await Promise.resolve();
  assert.deepEqual(switched, [['a', '/a2']]);

  scheduled[1].fn();
  await Promise.resolve();
  assert.deepEqual(switched, [['a', '/a2'], ['b', '/b2']]);

  // a も b もクールダウン、c は画像が 1 枚なのでこの刻みでは切り替えない
  const before = switched.length;
  scheduled[2].fn();
  await Promise.resolve();
  assert.equal(switched.length, before);

  hidden = true;
  slideshow.refresh();
  const queued = scheduled.length;
  assert.equal(slideshow.pausedReason(), 'hidden');
  // refresh しても隠れているあいだは次を予約しない
  assert.equal(scheduled.length, queued);

  hidden = false;
  now += 20000;
  slideshow.refresh();
  assert.equal(scheduled.at(-1).ms, 5000);
  scheduled.at(-1).fn();
  await Promise.resolve();
  assert.equal(switched.at(-1)[0], 'a');

  connection = { effectiveType: '3g' };
  slideshow.refresh();
  assert.equal(scheduled.at(-1).ms, 15000);

  connection = { saveData: true };
  slideshow.refresh();
  const afterSaveData = scheduled.length;
  assert.equal(slideshow.pausedReason(), 'network');
  assert.equal(scheduled.length, afterSaveData);

  connection = { effectiveType: '4g' };
  enabled = false;
  slideshow.refresh();
  assert.equal(slideshow.pausedReason(), 'off');

  slideshow.stop();
  enabled = true;
  slideshow.refresh();
  // stop したあとは refresh しても動かない
  assert.equal(scheduled.length, afterSaveData);
});
