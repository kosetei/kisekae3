// 一覧サムネイルのダウンロード順制御
// DOM 非依存: src 代入と load 監視は呼び出し側。キューは「何枚をどの順で開始するか」だけを決める
(function (root) {
  'use strict';

  // ブラウザーが HTTP/1.1 で 1 オリジンに許す並列接続数(6)が実際の上限。
  // 30 枚いっぺんに走らせると完了順がバラバラになり、カード高さの測り直しが続いてレイアウトが乱れる
  const DEFAULT_CONCURRENCY = 6;

  function createLazyCardQueue(options = {}) {
    const raw = Number(options.concurrency);
    const concurrency = Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_CONCURRENCY;
    // load(item, done): item のダウンロードを始め、完了(失敗含む)で done() を呼ぶ
    const load = typeof options.load === 'function' ? options.load : null;
    const pending = [];
    let active = 0;
    let generation = 0; // reset 前に始めた枠の done はカウントを壊さない

    function pump() {
      if (!load) return;
      while (active < concurrency && pending.length) {
        const item = pending.shift();
        const gen = generation;
        active += 1;
        let settled = false;
        load(item, () => {
          if (settled || gen !== generation) return;
          settled = true;
          active -= 1;
          pump();
        });
      }
    }

    return {
      // enqueue の順がそのままダウンロード開始順になる(呼び出し側が表示順に並べて渡す)
      enqueue(items) {
        for (const item of items) {
          if (item) pending.push(item);
        }
        pump();
      },
      // 既存の待ちの前に入れる。詳細から戻ったときの上側カードなど、IO を待たず始めたいとき用。6 枠は守る
      enqueueFront(items) {
        const list = [];
        for (const item of items) {
          if (item) list.push(item);
        }
        for (let i = list.length - 1; i >= 0; i -= 1) pending.unshift(list[i]);
        pump();
      },
      // 一覧を描き直すとき、前の枠の計数を忘れる(ブラウザーで始まったダウンロード自体は止められない)
      reset() {
        pending.length = 0;
        active = 0;
        generation += 1;
      },
      stats() {
        return { pending: pending.length, active, concurrency };
      },
    };
  }

  // src を付けたあとで呼ぶ。キャッシュ済みで load/error が来なくても complete なら done を一度だけ呼ぶ。
  // whenReady があればそれを先に使う（ImageSwitch.whenImageReady など）。成功・失敗どちらも done だけが必要。
  function whenCardImageSettled(image, done, whenReady) {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (typeof done === 'function') done();
    };
    if (typeof whenReady === 'function') {
      whenReady(image, finish, finish);
    } else if (image && typeof image.addEventListener === 'function') {
      image.addEventListener('load', finish, { once: true });
      image.addEventListener('error', finish, { once: true });
    }
    if (image && image.complete) finish();
  }

  root.LazyCards = {
    DEFAULT_CONCURRENCY,
    createLazyCardQueue,
    whenCardImageSettled,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
