// 画像の切り替え判定と、キャッシュ済み画像の load 待ち（DOM 操作は呼び出し側）
(function (root) {
  'use strict';

  // 1 秒以内に読み込みが済めばフェード、間に合わなければ重ねて表示する。
  // メイン画像は /display/ の非プログレッシブ WebP なので、届いた分から上から描かれることはほぼなく、
  // この待ちは遅い回線で完了まで古い画像を残すためのもの。
  const STAGE_PROGRESSIVE_WAIT_MS = 1000;

  // ?v= や絶対 URL の差を無視して、同じファイルかどうかを見る
  function imageUrlKey(url) {
    if (typeof url !== 'string' || !url) return '';
    try {
      return new URL(url, 'http://kisekae3.invalid').pathname;
    } catch {
      const queryAt = url.indexOf('?');
      return queryAt === -1 ? url : url.slice(0, queryAt);
    }
  }

  function sameResourceUrl(a, b) {
    const left = imageUrlKey(a);
    return Boolean(left) && left === imageUrlKey(b);
  }

  // src を付けたあとで呼ぶ。キャッシュ済みで load が来ない場合も complete なら進める
  function whenImageReady(image, onLoad, onError) {
    let settled = false;
    const succeed = () => {
      if (settled) return;
      settled = true;
      if (typeof onLoad === 'function') onLoad();
    };
    const fail = () => {
      if (settled) return;
      settled = true;
      if (typeof onError === 'function') onError();
    };
    if (typeof image.addEventListener === 'function') {
      image.addEventListener('load', succeed, { once: true });
      image.addEventListener('error', fail, { once: true });
    } else {
      image.onload = succeed;
      image.onerror = fail;
    }
    if (image.complete && image.naturalWidth) succeed();
  }

  // メイン画像の切り替え方針。タイマーと状態だけを持ち、DOM は触らない
  function createStageSwitchPlan(options = {}) {
    const waitMs = options.waitMs == null ? STAGE_PROGRESSIVE_WAIT_MS : options.waitMs;
    const setTimeoutFn = options.setTimeoutFn || setTimeout;
    const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
    let state = 'idle';
    let timer = null;

    const clearTimer = () => {
      if (timer == null) return;
      clearTimeoutFn(timer);
      timer = null;
    };

    const call = (name, ...args) => {
      const fn = options[name];
      if (typeof fn === 'function') fn(...args);
    };

    function notifyReady() {
      if (state === 'waiting') {
        clearTimer();
        state = 'fading';
        call('onFade');
      } else if (state === 'progressive') {
        state = 'done';
        call('onLoadedWhileProgressive');
      }
    }

    function notifyError() {
      if (state !== 'waiting' && state !== 'fading' && state !== 'progressive') return;
      const from = state;
      clearTimer();
      state = 'failed';
      call('onError', from);
    }

    function cancel() {
      if (state === 'done' || state === 'failed' || state === 'cancelled') return;
      clearTimer();
      state = 'cancelled';
    }

    if (options.alreadyReady) {
      state = 'fading';
      call('onFade');
    } else {
      state = 'waiting';
      timer = setTimeoutFn(() => {
        timer = null;
        if (state !== 'waiting') return;
        state = 'progressive';
        call('onProgressive');
      }, waitMs);
    }

    return {
      notifyReady,
      notifyError,
      cancel,
      getState: () => state,
    };
  }

  root.ImageSwitch = {
    STAGE_PROGRESSIVE_WAIT_MS,
    imageUrlKey,
    sameResourceUrl,
    whenImageReady,
    createStageSwitchPlan,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
