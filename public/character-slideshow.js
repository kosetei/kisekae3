// 一覧のスライドショー用の純関数（DOM なし）
(function (root) {
  'use strict';

  const STORAGE_KEY = 'kisekae3-character-slideshow';
  const TICK_MS = 5000;
  const SLOW_TICK_MS = 15000;
  const COOLDOWN_MS = 20000;
  const FADE_MS = 1500;
  const VISIBLE_RATIO = 0.5;

  // 一覧・小さな服画像は /thumb/ の縮小 WebP を使う
  function listDisplayUrl(url) {
    if (typeof url !== 'string' || !url.startsWith('/store/')) return url;
    const queryAt = url.indexOf('?');
    const pathname = queryAt === -1 ? url : url.slice(0, queryAt);
    const query = queryAt === -1 ? '' : url.slice(queryAt);
    return `/thumb/${pathname.slice('/store/'.length)}${query}`;
  }

  // キャラ画面のメイン画像は /display/ の 1600px WebP（生成画像は原生サイズのまま再圧縮で高画質）。
  // この WebP は非プログレッシブなので、1 秒待って重ねても上から順に描かれることはほぼない。
  // 1 秒の途中表示は、遅い回線で読み込み完了まで古い画像を残すのが主になる。
  function stageDisplayUrl(url) {
    if (typeof url !== 'string' || !url.startsWith('/store/')) return url;
    const queryAt = url.indexOf('?');
    const pathname = queryAt === -1 ? url : url.slice(0, queryAt);
    const query = queryAt === -1 ? '' : url.slice(queryAt);
    return `/display/${pathname.slice('/store/'.length)}${query}`;
  }

  function imageUrlsForCharacter(character) {
    if (!character) return [];
    const urls = [];
    const seen = new Set();
    const add = (url) => {
      if (typeof url !== 'string' || !url) return;
      const display = listDisplayUrl(url);
      if (!display || seen.has(display)) return;
      seen.add(display);
      urls.push(display);
    };
    add(character.iconUrl);
    const generated = character.generated && typeof character.generated === 'object'
      ? Object.values(character.generated)
      : [];
    for (const versions of generated) {
      if (!Array.isArray(versions)) continue;
      for (const version of versions) add(version && version.url);
    }
    return urls;
  }

  function urlsAreSame(a, b) {
    if (root.ImageSwitch && typeof root.ImageSwitch.sameResourceUrl === 'function') {
      return root.ImageSwitch.sameResourceUrl(a, b);
    }
    return a === b;
  }

  function pickNextUrl(urls, currentUrl, random) {
    if (!Array.isArray(urls) || urls.length < 2) return null;
    const others = urls.filter((url) => !urlsAreSame(url, currentUrl));
    const pool = others.length ? others : urls;
    const index = Math.floor((typeof random === 'function' ? random() : Math.random()) * pool.length);
    return pool[index] || null;
  }

  function isOnCooldown(lastSwitchedAt, now, cooldownMs) {
    if (lastSwitchedAt == null) return false;
    const windowMs = cooldownMs == null ? COOLDOWN_MS : cooldownMs;
    return now - lastSwitchedAt < windowMs;
  }

  function eligibleIds(ids, options) {
    const opts = options || {};
    const now = opts.now;
    const cooldownMs = opts.cooldownMs == null ? COOLDOWN_MS : opts.cooldownMs;
    const lastSwitchedAt = opts.lastSwitchedAt || new Map();
    const busyIds = opts.busyIds || new Set();
    const urlsById = opts.urlsById || new Map();
    if (!Array.isArray(ids)) return [];
    return ids.filter((id) => {
      if (busyIds.has(id)) return false;
      if (isOnCooldown(lastSwitchedAt.get(id), now, cooldownMs)) return false;
      const urls = urlsById.get(id) || [];
      return urls.length >= 2;
    });
  }

  function pickId(ids, random) {
    if (!Array.isArray(ids) || !ids.length) return null;
    const index = Math.floor((typeof random === 'function' ? random() : Math.random()) * ids.length);
    return ids[index] ?? null;
  }

  // 回線が遅いときは止めるか間隔を伸ばす。connection が取れない環境（iOS Safari）は通常間隔
  function slideshowDelayMs(connection) {
    if (!connection) return TICK_MS;
    if (connection.saveData) return null;
    const type = connection.effectiveType;
    if (type === 'slow-2g' || type === '2g') return null;
    if (type === '3g') return SLOW_TICK_MS;
    return TICK_MS;
  }

  function shouldTick({ enabled, hidden, delayMs }) {
    return Boolean(enabled) && !hidden && delayMs != null && delayMs > 0;
  }

  function loadEnabled(storage, options) {
    const opts = options || {};
    try {
      const saved = storage && storage.getItem(STORAGE_KEY);
      if (saved === 'on') return true;
      if (saved === 'off') return false;
    } catch (error) {
      // localStorage が使えないときは保存なしの既定値へ
    }
    if (opts.reducedMotion) return false;
    return true;
  }

  function saveEnabled(storage, enabled) {
    try {
      storage && storage.setItem(STORAGE_KEY, enabled ? 'on' : 'off');
    } catch (error) {
      // 保存できなくても動作は続ける
    }
  }

  function pausedReason({ enabled, hidden, delayMs }) {
    if (!enabled) return 'off';
    if (hidden) return 'hidden';
    if (delayMs == null) return 'network';
    return null;
  }

  function createSlideshow(options) {
    const opts = options || {};
    const now = opts.now || (() => Date.now());
    const random = opts.random || Math.random;
    const cooldownMs = opts.cooldownMs == null ? COOLDOWN_MS : opts.cooldownMs;
    const getConnection = opts.getConnection || (() => null);
    const isHidden = opts.isHidden || (() => false);
    const isEnabled = opts.isEnabled || (() => true);
    const getVisibleIds = opts.getVisibleIds || (() => []);
    const getUrls = opts.getUrls || (() => []);
    const getCurrentUrl = opts.getCurrentUrl || (() => '');
    const switchTo = opts.switchTo;
    const schedule = opts.schedule || ((fn, ms) => setTimeout(fn, ms));
    const clearSchedule = opts.clearSchedule || ((id) => clearTimeout(id));

    let timer = null;
    let stopped = true;
    const lastSwitchedAt = new Map();
    const busyIds = new Set();

    function delayMs() {
      return slideshowDelayMs(getConnection());
    }

    function running() {
      return shouldTick({
        enabled: isEnabled(),
        hidden: isHidden(),
        delayMs: delayMs(),
      });
    }

    function disarm() {
      if (timer == null) return;
      clearSchedule(timer);
      timer = null;
    }

    function arm() {
      if (stopped || timer != null || !running()) return;
      timer = schedule(tick, delayMs());
    }

    function tick() {
      timer = null;
      if (stopped || !running()) return;
      const urlsById = new Map();
      const visible = getVisibleIds();
      for (const id of visible) urlsById.set(id, getUrls(id));
      const chosen = pickId(eligibleIds(visible, {
        now: now(),
        cooldownMs,
        lastSwitchedAt,
        busyIds,
        urlsById,
      }), random);
      if (chosen && typeof switchTo === 'function') {
        const nextUrl = pickNextUrl(urlsById.get(chosen), getCurrentUrl(chosen), random);
        if (nextUrl) {
          busyIds.add(chosen);
          Promise.resolve(switchTo(chosen, nextUrl)).finally(() => {
            busyIds.delete(chosen);
            lastSwitchedAt.set(chosen, now());
          });
        }
      }
      arm();
    }

    return {
      start() {
        stopped = false;
        arm();
      },
      stop() {
        stopped = true;
        disarm();
      },
      refresh() {
        disarm();
        arm();
      },
      isRunning: running,
      delayMs,
      pausedReason() {
        return pausedReason({
          enabled: isEnabled(),
          hidden: isHidden(),
          delayMs: delayMs(),
        });
      },
    };
  }

  root.CharacterSlideshow = {
    STORAGE_KEY,
    TICK_MS,
    SLOW_TICK_MS,
    COOLDOWN_MS,
    FADE_MS,
    VISIBLE_RATIO,
    listDisplayUrl,
    stageDisplayUrl,
    imageUrlsForCharacter,
    pickNextUrl,
    isOnCooldown,
    eligibleIds,
    pickId,
    slideshowDelayMs,
    shouldTick,
    loadEnabled,
    saveEnabled,
    pausedReason,
    createSlideshow,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
