// 回線速度に合わせた並列ダウンロードキュー
// DOM 非依存: 画像作成・src 代入・load 監視は呼び出し側。キューは「いつダウンロードを開始するか」だけを決める
(function (root) {
  'use strict';

  // now: 今表示しなければならない画像（キャラ画面のメイン画像など）
  // soon: 今から表示する画像（画面近くの一览サムネイル、スライドショーの次の画像）
  // later: 先読み（キャラ画面の次の服など）。回線が遅いときは実行しない
  const PRIORITY = { now: 0, soon: 1, later: 2 };

  const DEFAULT_CONCURRENCY = 3;
  const MAX_CONCURRENCY = 6;

  // effectiveType → 並列数（スライドショーが 2G 相当で停止・3G 相当で間隔を伸ばすのと同じ方向）
  const CONCURRENCY_BY_EFFECTIVE_TYPE = {
    'slow-2g': 1,
    '2g': 1,
    '3g': 2,
    '4g': 4,
  };

  // 推定回線容量 (bytes/s) → 並列数。サムネイル生成待ちの時間も含めて体感に合わせて決める
  const THROUGHPUT_BANDS = [
    { minBytesPerSecond: 1000000, concurrency: 4 },
    { minBytesPerSecond: 250000, concurrency: 2 },
  ];

  // 先読み (later) を認める最小並列数。1 枠の回線では表示画像だけに回線を絞る
  const PREFETCH_MIN_CONCURRENCY = 2;

  function clampConcurrency(value, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback == null ? DEFAULT_CONCURRENCY : fallback;
    if (n < 1) return 1;
    return Math.min(MAX_CONCURRENCY, Math.floor(n));
  }

  function concurrencyFromConnection(connection) {
    if (!connection) return null;
    if (connection.saveData) return 1;
    const type = connection.effectiveType;
    if (type && CONCURRENCY_BY_EFFECTIVE_TYPE[type] != null) return CONCURRENCY_BY_EFFECTIVE_TYPE[type];
    const downlink = Number(connection.downlink);
    if (Number.isFinite(downlink) && downlink > 0) {
      if (downlink < 0.3) return 1;
      if (downlink < 1.5) return 2;
      return 4;
    }
    return null;
  }

  function concurrencyFromThroughput(bytesPerSecond) {
    if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return null;
    for (const band of THROUGHPUT_BANDS) {
      if (bytesPerSecond >= band.minBytesPerSecond) return band.concurrency;
    }
    return 1;
  }

  // ダウンロードサンプル（バイト数と時間）から回線容量を推定する。個別の乱高下に左右されない中央値
  // 並列ダウンロード中は 1 枚の実測が回線を共有して低くなるため、startMs/endMs を渡すと
  // 重複したダウンロード数で補正して 1 枚あたりではなく回線容量の推定にする
  function createThroughputEstimator(options = {}) {
    const raw = Number(options.maxSamples);
    const maxSamples = Number.isFinite(raw) && raw > 0 ? Math.min(50, Math.floor(raw)) : 8;
    const overlapWindowMs = Number(options.overlapWindowMs) > 0 ? Number(options.overlapWindowMs) : 10000;
    const maxOverlap = 8;
    const samples = [];
    const intervals = []; // 直近のダウンロード区間。重複数の数えに使う
    return {
      addSample({ bytes, durationMs, startMs, endMs } = {}) {
        const size = Number(bytes);
        const start = Number(startMs);
        const end = Number(endMs);
        const timed = Number.isFinite(start) && Number.isFinite(end) && end > start;
        const ms = timed ? end - start : Number(durationMs);
        if (!Number.isFinite(size) || size <= 0 || !Number.isFinite(ms) || ms <= 0) return false;
        let overlap = 1;
        if (timed) {
          for (const span of intervals) {
            if (span.start < end && span.end > start) overlap += 1;
          }
          overlap = Math.min(overlap, maxOverlap);
        }
        samples.push((size / (ms / 1000)) * overlap);
        if (samples.length > maxSamples) samples.shift();
        if (timed) {
          intervals.push({ start, end });
          for (let i = intervals.length - 1; i >= 0; i -= 1) {
            if (intervals[i].end < start - overlapWindowMs) intervals.splice(i, 1);
          }
          while (intervals.length > maxOverlap * 8) intervals.shift();
        }
        return true;
      },
      bytesPerSecond() {
        if (!samples.length) return null;
        const sorted = samples.slice().sort((a, b) => a - b);
        return sorted[Math.floor(sorted.length / 2)];
      },
      concurrency() {
        return concurrencyFromThroughput(this.bytesPerSecond());
      },
      sampleCount() {
        return samples.length;
      },
    };
  }

  function createPrefetchQueue(options = {}) {
    const keyOf = typeof options.keyOf === 'function' ? options.keyOf : (url) => String(url ?? '');
    const createImage = typeof options.createImage === 'function' ? options.createImage : null;
    const concurrencyOf = typeof options.concurrency === 'function' ? options.concurrency : () => options.concurrency;
    const schedule = options.schedule || ((fn, ms) => setTimeout(fn, ms));
    const clearSchedule = options.clearSchedule || ((id) => clearTimeout(id));
    // 監視を外した track がそのまま放置されないための安全タイムアウト
    const trackTimeoutMs = Number(options.trackTimeoutMs) > 0 ? Number(options.trackTimeoutMs) : 10000;
    // 非常に長いダウンロードの打ち切り。ブラウザー側のダウンロードは止められないので
    // 枠が空いて同じ画像をもう一度走り得るが、詰まり回避を優先する
    const activeTimeoutMs = Number(options.activeTimeoutMs) > 0 ? Number(options.activeTimeoutMs) : 60000;
    const prefetchMinConcurrency = Number(options.prefetchMinConcurrency) > 0
      ? Number(options.prefetchMinConcurrency)
      : PREFETCH_MIN_CONCURRENCY;

    const queues = [PRIORITY.now, PRIORITY.soon, PRIORITY.later].map(() => []);
    const active = new Map();
    const completed = new Set();
    let pumping = false;

    function concurrency() {
      return clampConcurrency(concurrencyOf());
    }

    function isPrefetch(entry) {
      return entry.priority === PRIORITY.later;
    }

    function queuedCount() {
      return queues.reduce((sum, queue) => sum + queue.length, 0);
    }

    function activePrefetches() {
      let count = 0;
      for (const entry of active.values()) {
        if (isPrefetch(entry)) count += 1;
      }
      return count;
    }

    // 先読みは「表示画像用に 1 枠以上あけたとき」だけ始める
    function takeNext(limit) {
      const prefetchSlots = Math.max(0, limit - 1);
      const prefetching = activePrefetches();
      for (let p = 0; p < queues.length; p += 1) {
        const queue = queues[p];
        if (!queue.length) continue;
        if (p === PRIORITY.later) {
          if (limit < prefetchMinConcurrency) return null;
          if (prefetching >= prefetchSlots) return null;
        }
        return queue.shift();
      }
      return null;
    }

    function pump() {
      if (pumping) return;
      pumping = true;
      try {
        for (;;) {
          const limit = concurrency();
          if (active.size >= limit) break;
          const entry = takeNext(limit);
          if (!entry) break;
          active.set(entry.key, entry);
          start(entry);
        }
      } finally {
        pumping = false;
      }
    }

    function settle(entry, ok) {
      if (active.get(entry.key) !== entry) return;
      active.delete(entry.key);
      if (entry.timer != null) {
        clearSchedule(entry.timer);
        entry.timer = null;
      }
      if (ok) completed.add(entry.key);
      entry.resolve(Boolean(ok));
      pump();
    }

    function watchImage(entry, image) {
      const done = () => settle(entry, true);
      const fail = () => settle(entry, false);
      if (typeof image.addEventListener === 'function') {
        image.addEventListener('load', done, { once: true });
        image.addEventListener('error', fail, { once: true });
      } else {
        image.onload = done;
        image.onerror = fail;
      }
      if (image.complete && image.naturalWidth) done();
    }

    function start(entry) {
      entry.timer = schedule(() => settle(entry, false), activeTimeoutMs);
      if (entry.imgs.length) {
        // マージされた要求の画像すべてに src を代入する（最初の 1 枚だけ代入して他が空白のままにならないようにする）
        for (const img of entry.imgs) img.src = entry.url;
        watchImage(entry, entry.imgs[0]);
      } else if (createImage) {
        const image = createImage();
        watchImage(entry, image);
        image.src = entry.url;
      } else {
        settle(entry, false);
        return;
      }
      if (entry.onStart) entry.onStart();
    }

    // すでにダウンロード済みの画像は src を代入するだけでよい（ネットワークは走らない）
    function grantImmediately(entry) {
      for (const img of entry.imgs) img.src = entry.url;
      if (entry.onStart) entry.onStart();
      entry.resolve(true);
    }

    function findPending(key) {
      for (const queue of queues) {
        const found = queue.find((entry) => entry.key === key);
        if (found) return found;
      }
      return null;
    }

    function request(url, opts = {}) {
      if (!url) return Promise.resolve(false);
      const key = keyOf(url);
      const priority = PRIORITY[opts.priority] != null ? PRIORITY[opts.priority] : PRIORITY.soon;
      const entry = {
        url,
        key,
        priority,
        tags: opts.tag != null ? [opts.tag] : [],
        imgs: opts.img ? [opts.img] : [],
        onStart: typeof opts.onStart === 'function' ? opts.onStart : null,
        timer: null,
      };
      entry.promise = new Promise((resolve) => { entry.resolve = resolve; });

      if (completed.has(key)) {
        grantImmediately(entry);
        return entry.promise;
      }
      const running = active.get(key);
      if (running) {
        // 同じ URL がダウンロード中。src を代入するだけ（重複要求の抑制はブラウザー任せ）
        if (entry.imgs.length) {
          for (const img of entry.imgs) img.src = entry.url;
          if (entry.onStart) entry.onStart();
        }
        return running.promise;
      }
      const pending = findPending(key);
      if (pending) {
        // キューの中で優先度が上がったら（次の服の先読み→今選ぶ など）繰り上げる
        if (priority < pending.priority) {
          const queue = queues[pending.priority];
          const at = queue.indexOf(pending);
          if (at >= 0) queue.splice(at, 1);
          pending.priority = priority;
          queues[priority].push(pending);
        }
        // 同じ URL の待機要求は 1 枚のダウンロードにまとめる。関わる画像・タグはすべて覚える
        for (const img of entry.imgs) if (!pending.imgs.includes(img)) pending.imgs.push(img);
        for (const tag of entry.tags) if (!pending.tags.includes(tag)) pending.tags.push(tag);
        pump();
        return pending.promise;
      }
      if (priority === PRIORITY.later && concurrency() < prefetchMinConcurrency) {
        // 遅い回線では先読みをせず、表示しなければならない画像だけに回線を絞る
        entry.resolve(false);
        return entry.promise;
      }
      queues[priority].push(entry);
      pump();
      return entry.promise;
    }

    // ブラウザーが開始したダウンロード（HTML に埋め込んだメイン画像など）を枠を使い中だと登録し、
    // 先読みなどを待たせる。監視を外してもタイムアウトで枠は戻る
    function track(url, opts = {}) {
      const key = keyOf(url);
      if (completed.has(key)) return { finish: () => {}, fail: () => {} };
      const running = active.get(key);
      if (running) return { finish: () => settle(running, true), fail: () => settle(running, false) };
      const entry = {
        url,
        key,
        priority: PRIORITY.now,
        tags: opts.tag != null ? [opts.tag] : [],
        imgs: [],
        onStart: null,
        timer: null,
      };
      entry.resolve = () => {};
      entry.promise = Promise.resolve(false);
      active.set(key, entry);
      entry.timer = schedule(() => settle(entry, false), trackTimeoutMs);
      return {
        finish: () => settle(entry, true),
        fail: () => settle(entry, false),
      };
    }

    // ダウンロード中の枠を離す。ブラウザーで始まったダウンロード自体は確実には止められないので、
    // その分回線を使うことは許容する（枠の解放が目的）
    function settleActive(url, ok) {
      const entry = active.get(keyOf(url));
      if (entry) settle(entry, Boolean(ok));
    }

    function cancelPending(filter = {}) {
      const wantTag = filter.tag;
      const wantPriority = filter.priority != null ? PRIORITY[filter.priority] : null;
      let removed = 0;
      for (const queue of queues) {
        for (let i = queue.length - 1; i >= 0; i -= 1) {
          const entry = queue[i];
          if (wantTag != null && !entry.tags.includes(wantTag)) continue;
          if (wantPriority != null && entry.priority !== wantPriority) continue;
          queue.splice(i, 1);
          removed += 1;
          entry.resolve(false);
        }
      }
      return removed;
    }

    return {
      request,
      track,
      settleActive,
      cancelPending,
      refresh: pump,
      isCompleted: (url) => completed.has(keyOf(url)),
      concurrency,
      stats: () => ({ active: active.size, queued: queuedCount(), concurrency: concurrency() }),
    };
  }

  root.PrefetchQueue = {
    PRIORITY,
    DEFAULT_CONCURRENCY,
    MAX_CONCURRENCY,
    CONCURRENCY_BY_EFFECTIVE_TYPE,
    THROUGHPUT_BANDS,
    PREFETCH_MIN_CONCURRENCY,
    clampConcurrency,
    concurrencyFromConnection,
    concurrencyFromThroughput,
    createThroughputEstimator,
    createPrefetchQueue,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
