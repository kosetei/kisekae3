// 画面内の生成キュー（ページを再読み込みすると消える）
// DOM 非依存: 実際の生成は run(item, { retry }) に任せ、ここは「順番・重複排除・GPU 使用中の再試行・一時停止」だけを決める。
//
// run(item, { retry }) の戻り値:
//   { ok: true }                成功。次へ進む
//   { ok: false }               失敗（その項目は捨てて次へ進む）
//   { ok: false, gpuBusy: true } GPU 使用権が取れなかった（409 gpu_busy）。1 回だけ待ってやり直す
//   { ok: false, pause: true }  今は生成できない（ComfyUI 停止中など）。項目は先頭に戻して一時停止する
(function (root) {
  'use strict';

  const DEFAULT_RETRY_DELAY_MS = 5000;

  function itemKey(character, dress) {
    return `${character}\u0000${dress}`;
  }

  function createGenerationQueue(options = {}) {
    const run = typeof options.run === 'function' ? options.run : async () => ({ ok: false });
    const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
    const onPause = typeof options.onPause === 'function' ? options.onPause : () => {};
    const rawDelay = Number(options.retryDelayMs);
    const retryDelayMs = Number.isFinite(rawDelay) && rawDelay >= 0 ? rawDelay : DEFAULT_RETRY_DELAY_MS;
    const delay = typeof options.delay === 'function'
      ? options.delay
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    const pending = [];
    let current = null;
    let retrying = false; // GPU 使用中で、再試行まで待っている間
    let paused = false;
    let processing = false;

    function notify() {
      try { onChange(snapshot()); } catch { /* 表示更新の失敗でキューを止めない */ }
    }

    function snapshot() {
      return {
        running: current,
        retrying,
        pending: pending.length,
        paused,
        total: pending.length + (current ? 1 : 0),
      };
    }

    function has(character, dress) {
      const key = itemKey(character, dress);
      if (current && itemKey(current.character, current.dress) === key) return true;
      return pending.some((item) => itemKey(item.character, item.dress) === key);
    }

    async function safeRun(item, runOptions) {
      try {
        return (await run(item, runOptions)) || { ok: false };
      } catch {
        return { ok: false };
      }
    }

    async function pump() {
      if (processing || paused) return;
      processing = true;
      try {
        while (!paused && pending.length) {
          const item = pending.shift();
          current = item;
          retrying = false;
          notify();
          let result = await safeRun(item, { retry: false });
          if (result.gpuBusy) {
            // 仕事が残っているこの間だけ、1 回だけ待ってやり直す（定期的な問い合わせはしない）
            retrying = true;
            notify();
            await delay(retryDelayMs);
            retrying = false;
            result = await safeRun(item, { retry: true });
          }
          current = null;
          if (result.gpuBusy || result.pause) {
            // キューは捨てず、この項目を先頭に戻して止める。再開は enqueue か resume()
            pending.unshift(item);
            paused = true;
            notify();
            try { onPause(item, result.gpuBusy ? 'gpu_busy' : 'unavailable'); } catch { /* 無視 */ }
            break;
          }
          notify();
        }
      } finally {
        current = null;
        retrying = false;
        processing = false;
        notify();
      }
    }

    return {
      // item: { character, dress, ... }。戻り値: 'started'（すぐ始めた）/ 'queued'（待ち行列に入れた）/ 'duplicate'（すでにキューか生成中）
      enqueue(item) {
        if (!item || !item.character || !item.dress) return 'invalid';
        if (has(item.character, item.dress)) return 'duplicate';
        const idle = !processing && !paused;
        pending.push(item);
        paused = false; // 利用者が追加したので、止まっていれば再開する
        notify();
        pump();
        return idle ? 'started' : 'queued';
      },
      // 先頭から順に追加する。重複は数えるだけで入れない
      enqueueMany(items) {
        let added = 0;
        let duplicates = 0;
        for (const item of items || []) {
          if (!item || !item.character || !item.dress) continue;
          if (has(item.character, item.dress)) { duplicates += 1; continue; }
          pending.push(item);
          added += 1;
        }
        if (added) {
          paused = false;
          notify();
          pump();
        }
        return { added, duplicates };
      },
      has,
      // 'running'（生成中）/ 'queued'（生成待ち）/ null。GPU 待ちの再試行を待っている項目は生成待ち扱い
      statusOf(character, dress) {
        const key = itemKey(character, dress);
        if (current && itemKey(current.character, current.dress) === key) return retrying ? 'queued' : 'running';
        return pending.some((item) => itemKey(item.character, item.dress) === key) ? 'queued' : null;
      },
      // 生成中の 1 件は止めず、待っている項目だけ空にする
      clear() {
        const removed = pending.length;
        pending.length = 0;
        paused = false;
        notify();
        return removed;
      },
      resume() {
        if (!paused) return;
        paused = false;
        notify();
        pump();
      },
      snapshot,
    };
  }

  root.GenerationQueue = {
    DEFAULT_RETRY_DELAY_MS,
    createGenerationQueue,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
