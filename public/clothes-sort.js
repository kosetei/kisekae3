// 服の並び替え用の純関数（DOM なし）
(function (root) {
  'use strict';

  const STORAGE_KEY = 'kisekae3-clothes-sort';
  const SORTS = ['default', 'generated', 'generated-asc', 'videos', 'videos-recent', 'random'];

  function loadSort(storage) {
    try {
      const saved = storage && storage.getItem(STORAGE_KEY);
      if (SORTS.includes(saved)) return saved;
    } catch (error) {
      // localStorage が使えないときは既定値へ
    }
    return 'default';
  }

  function saveSort(storage, sort) {
    try {
      storage && storage.setItem(STORAGE_KEY, SORTS.includes(sort) ? sort : 'default');
    } catch (error) {
      // 保存できなくても動作は続ける
    }
  }

  function generatedCount(dress, characters) {
    if (dress && Number.isInteger(dress.generatedCount) && dress.generatedCount >= 0) {
      return dress.generatedCount;
    }
    if (!dress || !Array.isArray(characters)) return 0;
    let total = 0;
    for (const character of characters) {
      const versions = character && character.generated && character.generated[dress.id];
      if (Array.isArray(versions)) total += versions.length;
    }
    return total;
  }

  function generatedCountLabel(count) {
    const n = Number.isInteger(count) && count >= 0 ? count : 0;
    return `全${n}回`;
  }

  function videoCount(dress) {
    const count = Number(dress && dress.videoCount);
    return Number.isInteger(count) && count >= 0 ? count : 0;
  }

  function latestVideoAt(dress) {
    const time = Date.parse(dress && dress.latestVideoAt);
    return Number.isFinite(time) ? time : 0;
  }

  function shuffle(items, random) {
    const list = Array.isArray(items) ? items.slice() : [];
    const rand = typeof random === 'function' ? random : Math.random;
    for (let i = list.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = list[i];
      list[i] = list[j];
      list[j] = tmp;
    }
    return list;
  }

  function shuffleIds(items, random) {
    return shuffle(items, random).map((item) => item.id);
  }

  // ランダム順に入っていない服を末尾へ足す。追加分はシャッフルする
  function mergeRandomIds(items, randomIds, random) {
    const list = Array.isArray(items) ? items : [];
    const known = new Set();
    const ordered = [];
    for (const id of Array.isArray(randomIds) ? randomIds : []) {
      if (known.has(id)) continue;
      if (!list.some((item) => item.id === id)) continue;
      known.add(id);
      ordered.push(id);
    }
    const added = list.filter((item) => !known.has(item.id));
    const shuffledAdded = added.length ? shuffleIds(added, random) : [];
    return { ids: [...ordered, ...shuffledAdded], added: shuffledAdded };
  }

  function sortClothes(items, sort, options) {
    const list = Array.isArray(items) ? items.slice() : [];
    const opts = options || {};
    if (sort === 'random') {
      const { ids } = mergeRandomIds(list, opts.randomIds, opts.random);
      const byId = new Map(list.map((item) => [item.id, item]));
      return ids.map((id) => byId.get(id)).filter(Boolean);
    }
    if (sort === 'generated' || sort === 'generated-asc') {
      const direction = sort === 'generated' ? -1 : 1;
      const decorated = list.map((item, index) => ({
        item,
        index,
        count: generatedCount(item, opts.characters),
      }));
      decorated.sort((a, b) => (a.count - b.count) * direction || a.index - b.index);
      return decorated.map((entry) => entry.item);
    }
    if (sort === 'videos' || sort === 'videos-recent') {
      const decorated = list.map((item, index) => ({
        item,
        index,
        count: videoCount(item),
        latest: latestVideoAt(item),
      }));
      decorated.sort((a, b) => (
        sort === 'videos'
          ? (b.count - a.count)
          : (b.latest - a.latest || b.count - a.count)
      ) || a.index - b.index);
      return decorated.map((entry) => entry.item);
    }
    return list;
  }

  root.ClothesSort = {
    STORAGE_KEY,
    SORTS,
    loadSort,
    saveSort,
    generatedCount,
    generatedCountLabel,
    videoCount,
    latestVideoAt,
    shuffle,
    shuffleIds,
    mergeRandomIds,
    sortClothes,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
