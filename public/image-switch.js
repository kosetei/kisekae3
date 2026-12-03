// 画像の切り替え判定と、キャッシュ済み画像の load 待ち（DOM 操作は呼び出し側）
(function (root) {
  'use strict';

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

  root.ImageSwitch = {
    imageUrlKey,
    sameResourceUrl,
    whenImageReady,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
