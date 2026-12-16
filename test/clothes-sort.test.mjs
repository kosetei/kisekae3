import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'public/clothes-sort.js'), 'utf8');
const context = { Map, Set, Math, globalThis: {} };
context.globalThis = context;
vm.createContext(context);
vm.runInContext(source, context);
const ClothesSort = context.ClothesSort;
const ids = (items) => Array.from(items, (item) => item.id);

const clothes = [
  { id: 'd1' },
  { id: 'd2' },
  { id: 'd3' },
  { id: 'd4' },
];
const characters = [
  {
    id: 'chara1',
    generated: {
      d1: [{ file: 'a' }, { file: 'b' }],
      d2: [{ file: 'c' }],
    },
  },
  {
    id: 'chara2',
    generated: {
      d1: [{ file: 'd' }],
      d3: [{ file: 'e' }, { file: 'f' }, { file: 'g' }],
    },
  },
];

test('生成回数は全キャラの生成画像枚数を合計する', () => {
  assert.equal(ClothesSort.generatedCount({ id: 'd1' }, characters), 3);
  assert.equal(ClothesSort.generatedCount({ id: 'd2' }, characters), 1);
  assert.equal(ClothesSort.generatedCount({ id: 'd3' }, characters), 3);
  assert.equal(ClothesSort.generatedCount({ id: 'd4' }, characters), 0);
  assert.equal(ClothesSort.generatedCount({ id: 'd1', generatedCount: 9 }, characters), 9);
  assert.equal(ClothesSort.generatedCount(null, characters), 0);
  assert.equal(ClothesSort.generatedCountLabel(3), '全3回');
  assert.equal(ClothesSort.generatedCountLabel(0), '全0回');
});

test('多い順・少ない順は回数で並べ、同じ回数なら元の順を保つ', () => {
  assert.deepEqual(ids(ClothesSort.sortClothes(clothes, 'default')), ['d1', 'd2', 'd3', 'd4']);
  assert.deepEqual(
    ids(ClothesSort.sortClothes(clothes, 'generated', { characters })),
    ['d1', 'd3', 'd2', 'd4'],
  );
  assert.deepEqual(
    ids(ClothesSort.sortClothes(clothes, 'generated-asc', { characters })),
    ['d4', 'd2', 'd1', 'd3'],
  );
  // カタログ側の generatedCount があればそれを使う
  const withCounts = [
    { id: 'd1', generatedCount: 1 },
    { id: 'd2', generatedCount: 5 },
    { id: 'd3', generatedCount: 5 },
  ];
  assert.deepEqual(ids(ClothesSort.sortClothes(withCounts, 'generated')), ['d2', 'd3', 'd1']);
});

test('動画の多い順と最近生成した順はカタログの件数と時刻を使う', () => {
  const clothes = [
    { id: 'd1', videoCount: 1, latestVideoAt: '2026-01-02T00:00:00.000Z' },
    { id: 'd2', videoCount: 4, latestVideoAt: '2026-01-01T00:00:00.000Z' },
    { id: 'd3', videoCount: 4, latestVideoAt: '2026-01-03T00:00:00.000Z' },
    { id: 'd4' },
  ];
  assert.deepEqual(ids(ClothesSort.sortClothes(clothes, 'videos')), ['d2', 'd3', 'd1', 'd4']);
  assert.deepEqual(ids(ClothesSort.sortClothes(clothes, 'videos-recent')), ['d3', 'd1', 'd2', 'd4']);
  assert.equal(ClothesSort.videoCount({ videoCount: 2 }), 2);
  assert.equal(ClothesSort.videoCount({}), 0);
  assert.equal(ClothesSort.latestVideoAt({ latestVideoAt: '2026-01-01T00:00:00.000Z' }) > 0, true);
  assert.equal(ClothesSort.latestVideoAt({}), 0);
});

test('ランダム順は渡した ID の順を保ち、未知の服は末尾に足す', () => {
  const ordered = ClothesSort.sortClothes(clothes, 'random', { randomIds: ['d3', 'd1'] });
  assert.deepEqual(ids(ordered).slice(0, 2), ['d3', 'd1']);
  assert.deepEqual(new Set(ids(ordered)), new Set(['d1', 'd2', 'd3', 'd4']));
  assert.equal(ordered.length, 4);

  const merged = ClothesSort.mergeRandomIds(clothes, ['d3', 'd1', 'gone'], () => 0.999);
  assert.deepEqual(Array.from(merged.ids), ['d3', 'd1', 'd2', 'd4']);
  assert.deepEqual(Array.from(merged.added), ['d2', 'd4']);

  const shuffled = ClothesSort.shuffleIds(clothes, () => 0);
  assert.deepEqual(Array.from(shuffled), ['d2', 'd3', 'd4', 'd1']);
  assert.deepEqual(new Set(shuffled), new Set(['d1', 'd2', 'd3', 'd4']));
});

test('並びの選択は localStorage に保存し、未知の値は登録順に戻す', () => {
  const store = new Map();
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, value),
  };
  assert.equal(ClothesSort.loadSort(storage), 'default');
  ClothesSort.saveSort(storage, 'generated');
  assert.equal(store.get(ClothesSort.STORAGE_KEY), 'generated');
  assert.equal(ClothesSort.loadSort(storage), 'generated');
  ClothesSort.saveSort(storage, 'nope');
  assert.equal(ClothesSort.loadSort(storage), 'default');
});
