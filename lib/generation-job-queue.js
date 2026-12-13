// kisekae3 サーバー側の生成キュー。
//
// 画面（ブラウザ）ではなくサーバーが正本を持つ。ブラウザを閉じても、別の
// タブや端末から開いても、同じ列が見える。ここでいう「待ち」は ComfyUI へ
// 投入される前段の待ちであり、ComfyUI 自身の queue_running / queue_pending
// とは別に数える。portal は両者を合成して表示する。
import { randomUUID } from 'node:crypto';

const DEFAULT_RETRY_DELAY_MS = 5000;
const DEFAULT_RESUME_RETRY_MS = 30_000;
const DEFAULT_RECENT_LIMIT = 50;
const DEFAULT_RECENT_MS = 30 * 60 * 1000;

function publicError(error) {
  const message = String(error?.message || error || 'generation failed').slice(0, 300);
  const code = typeof error?.code === 'string' && error.code ? error.code : 'generation_failed';
  return { message, code };
}

export function createGenerationJobQueue(options = {}) {
  const execute = typeof options.execute === 'function'
    ? options.execute
    : async () => { throw new Error('generation executor is not configured'); };
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const makeId = typeof options.id === 'function' ? options.id : () => randomUUID();
  const retryDelayMs = Number.isFinite(options.retryDelayMs) && options.retryDelayMs >= 0
    ? options.retryDelayMs
    : DEFAULT_RETRY_DELAY_MS;
  const resumeRetryMs = Number.isFinite(options.resumeRetryMs) && options.resumeRetryMs > 0
    ? options.resumeRetryMs
    : DEFAULT_RESUME_RETRY_MS;
  const delay = typeof options.delay === 'function'
    ? options.delay
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const recentLimit = Number.isSafeInteger(options.recentLimit) && options.recentLimit > 0
    ? options.recentLimit
    : DEFAULT_RECENT_LIMIT;
  const recentMs = Number.isFinite(options.recentMs) && options.recentMs > 0
    ? options.recentMs
    : DEFAULT_RECENT_MS;

  const queue = [];
  const recent = [];
  let processing = false;
  let paused = false;
  let pauseReason = null;
  let resumeTimer = null;

  // gpu_busy / comfy_unavailable で止まったあとも、GPU が空いたり ComfyUI が
  // 戻ったりしたら自动生成を再開する（2026-12-13 ユーザー報告: OpenCode が
  // 止まっているのに、キューに入れた生成が始まらない）。まだ忙しいなら同じ
  // 間隔で何度も試す。新しい投入や手動 resume が来たらタイマーを止めて
  // やり直す。
  function clearResumeRetry() {
    if (resumeTimer) {
      clearTimeout(resumeTimer);
      resumeTimer = null;
    }
  }

  function scheduleResumeRetry() {
    if (resumeTimer || !queue.length) return;
    resumeTimer = setTimeout(() => {
      resumeTimer = null;
      if (!paused || !queue.length) return;
      paused = false;
      pauseReason = null;
      void pump();
    }, resumeRetryMs);
    resumeTimer.unref?.();
  }

  const keyOf = (job) => `${job.character}\u0000${job.dress}`;

  function publicJob(job) {
    return {
      id: job.id,
      character: job.character,
      dress: job.dress,
      variantId: job.variantId,
      force: Boolean(job.force),
      seed: job.seed ?? null,
      disableLora: Boolean(job.disableLora),
      fromEditor: Boolean(job.fromEditor),
      status: job.status,
      promptId: job.promptId || null,
      createdAt: job.createdAt,
      startedAt: job.startedAt || null,
      finishedAt: job.finishedAt || null,
      attempts: job.attempts || 0,
      result: job.result || null,
      error: job.error || null,
    };
  }

  function pruneRecent(at = now()) {
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      if (!recent[i].finishedAt || at - recent[i].finishedAt > recentMs) recent.splice(i, 1);
    }
    recent.sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
    if (recent.length > recentLimit) recent.length = recentLimit;
  }

  function finishHead(job, status, result = null, error = null) {
    const index = queue.indexOf(job);
    if (index >= 0) queue.splice(index, 1);
    job.status = status;
    job.finishedAt = now();
    job.result = result;
    job.error = error;
    recent.unshift(job);
    pruneRecent(job.finishedAt);
  }

  async function pump() {
    if (processing || paused) return;
    processing = true;
    try {
      while (!paused && queue.length) {
        const job = queue[0];
        job.status = 'running';
        job.startedAt ||= now();
        job.lastAttemptAt = now();
        job.attempts = (job.attempts || 0) + 1;
        job.error = null;
        const report = (patch = {}) => {
          if (typeof patch.promptId === 'string' && patch.promptId) job.promptId = patch.promptId;
        };
        try {
          const result = await execute(job, report);
          finishHead(job, 'completed', result || null, null);
        } catch (error) {
          const code = typeof error?.code === 'string' ? error.code : '';
          if (code === 'gpu_busy' && !job._gpuRetried) {
            job._gpuRetried = true;
            job.status = 'queued';
            job.error = publicError(error);
            await delay(retryDelayMs);
            continue;
          }
          if (code === 'gpu_busy' || code === 'comfy_unavailable') {
            job.status = 'queued';
            job.error = publicError(error);
            paused = true;
            pauseReason = code === 'gpu_busy' ? 'gpu_busy' : 'unavailable';
            scheduleResumeRetry();
            break;
          }
          finishHead(job, 'failed', null, publicError(error));
        }
      }
    } finally {
      processing = false;
      if (!paused && queue.length) void pump();
    }
  }

  function snapshot() {
    pruneRecent();
    const queuedJobs = queue.filter((job) => job.status === 'queued');
    const runningJobs = queue.filter((job) => job.status === 'running');
    return {
      available: true,
      observedAt: new Date(now()).toISOString(),
      paused,
      pauseReason,
      counts: {
        queued: queuedJobs.length,
        running: runningJobs.length,
        pending: queuedJobs.length,
        totalActive: queue.length,
        recent: recent.length,
      },
      jobs: [...queue, ...recent].map(publicJob),
    };
  }

  return {
    enqueue(payload = {}) {
      const existing = queue.find((job) => keyOf(job) === keyOf(payload));
      if (existing) return { job: publicJob(existing), duplicate: true };
      const at = now();
      const job = {
        ...payload,
        id: makeId(),
        status: 'queued',
        promptId: null,
        createdAt: at,
        startedAt: null,
        finishedAt: null,
        attempts: 0,
        result: null,
        error: null,
        _gpuRetried: false,
      };
      queue.push(job);
      if (paused) {
        paused = false;
        pauseReason = null;
        clearResumeRetry();
      }
      void pump();
      return { job: publicJob(job), duplicate: false };
    },

    snapshot,

    clearPending() {
      let removed = 0;
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (queue[i].status !== 'queued') continue;
        const [job] = queue.splice(i, 1);
        job.status = 'cancelled';
        job.finishedAt = now();
        job.error = { message: '生成待ちを空にしました', code: 'cancelled' };
        recent.unshift(job);
        removed += 1;
      }
      if (!queue.length) {
        paused = false;
        pauseReason = null;
        clearResumeRetry();
      }
      pruneRecent();
      return removed;
    },

    resume() {
      if (!paused) return false;
      paused = false;
      pauseReason = null;
      clearResumeRetry();
      void pump();
      return true;
    },

    inspect() {
      return { processing, paused, queued: queue.length };
    },
  };
}
