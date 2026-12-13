// 生成ボタンを押してからサーバーのキューへ入るまでの「要求中」表示の純状態（DOM なし）。
//
// サーバー側のキュー（lib/generation-job-queue.js）が正本。ここが持つのは、
// クリックからブラウザの投影（GET /api/generation-jobs）が届くまでのつなぎだけ。
// ページの再読み込みや他のタブでは消えるが、サーバーのキューは残るので投影が埋める。
//
// キーは character\0dress（ID は英数字のみのため区切り文字は衝突しない）。
// 引き継ぎ: サーバー側に queued / running のジョブが現れたら mark を外す（reconcile）。
// 安全策: STALE_MS を超えても引き継がれない mark（応答喪失・キュー空など）は捨てる。
// POST のタイムアウトは 30 秒（public/app.js の createGenerationJob）。
(function (root) {
  'use strict';

  const SEPARATOR = '\u0000';
  const STALE_MS = 60 * 1000;

  const pending = new Map(); // key -> mark した時刻（ms）

  function keyOf(characterId, dressId) {
    return `${characterId}${SEPARATOR}${dressId}`;
  }

  function pruneStale(now) {
    for (const [key, at] of pending) {
      if (now - at > STALE_MS) pending.delete(key);
    }
  }

  root.GenerationPending = {
    STALE_MS,
    keyOf,
    mark(characterId, dressId, at = Date.now()) {
      pending.set(keyOf(characterId, dressId), at);
    },
    clear(characterId, dressId) {
      pending.delete(keyOf(characterId, dressId));
    },
    isPending(characterId, dressId, now = Date.now()) {
      const key = keyOf(characterId, dressId);
      const at = pending.get(key);
      if (at === undefined) return false;
      if (now - at > STALE_MS) {
        pending.delete(key);
        return false;
      }
      return true;
    },
    size(now = Date.now()) {
      pruneStale(now);
      return pending.size;
    },
    // サーバー投影への引き継ぎ: queued / running のジョブがあるキャラ×服の
    // mark を外す。外した数を返す。配列でなければ何もしない。
    reconcile(jobs, now = Date.now()) {
      pruneStale(now);
      if (!pending.size || !Array.isArray(jobs)) return 0;
      let removed = 0;
      for (const key of [...pending.keys()]) {
        const split = key.indexOf(SEPARATOR);
        const character = key.slice(0, split);
        const dress = key.slice(split + 1);
        const handedOff = jobs.some((job) => (
          (job.status === 'queued' || job.status === 'running')
          && job.character === character
          && job.dress === dress
        ));
        if (handedOff) {
          pending.delete(key);
          removed += 1;
        }
      }
      return removed;
    },
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
