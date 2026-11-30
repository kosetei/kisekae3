// desktop GPU の使用権（Pi の受付 http://192.168.10.119:8091）。
//
// 仕様: kosetei/opencode-memory の shared/gpu-share.md。
// 生成の直前に借り、生成中は約 60 秒ごとに更新し、キューが空になったら返す。
// start_comfy のエンジン起動だけなら借りない（このモジュールは呼ばない）。
// 受付に数秒で届かなければ、使用権なしで生成を進める。
// 使用権なしの生成が終わり、キューが空なら、返すときと同じ待ちのあとで
// ComfyUI のモデルを VRAM から外す（options.freeGpuMemory）。
// token はログにもレスポンスにも出さない。
import http from 'node:http';
import https from 'node:https';

const DEFAULT_URL = 'http://192.168.10.119:8091';
const DEFAULT_HOLDER = 'kisekae3';
const DEFAULT_JOB = 'generate';
const DEFAULT_KIND = 'comfy';
const DEFAULT_TTL_SEC = 180;
const DEFAULT_CONNECT_TIMEOUT_MS = 4000;
const DEFAULT_REQUEST_TIMEOUT_MS = 20000;
const DEFAULT_RENEW_INTERVAL_MS = 60_000;
const DEFAULT_RELEASE_DELAY_MS = 8000;
const UNREACHABLE_CODES = new Set([
  'LEASE_CONNECT_TIMEOUT',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function nonNegativeInt(value, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : fallback;
}

function clipField(value, fallback, max = 80) {
  const text = String(value ?? '').trim();
  if (!text || /[\n\r]/.test(text)) return fallback;
  return text.slice(0, max);
}

export function leaseConfig(env = process.env) {
  const url = String(env.GPU_LEASE_URL ?? '').trim().replace(/\/+$/, '');
  return {
    url: url || DEFAULT_URL,
    holder: clipField(env.GPU_LEASE_HOLDER, DEFAULT_HOLDER),
    job: clipField(env.GPU_LEASE_JOB, DEFAULT_JOB),
    kind: DEFAULT_KIND,
    ttlSec: DEFAULT_TTL_SEC,
    connectTimeoutMs: positiveInt(env.GPU_LEASE_TIMEOUT_MS, DEFAULT_CONNECT_TIMEOUT_MS),
    requestTimeoutMs: positiveInt(env.GPU_LEASE_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS),
    renewIntervalMs: positiveInt(env.GPU_LEASE_RENEW_INTERVAL_MS, DEFAULT_RENEW_INTERVAL_MS),
    releaseDelayMs: nonNegativeInt(env.GPU_LEASE_RELEASE_DELAY_MS, DEFAULT_RELEASE_DELAY_MS),
  };
}

export function isUnreachableError(error) {
  return Boolean(error && UNREACHABLE_CODES.has(error.code));
}

export function formatGpuBusyMessage(details = {}) {
  if (details.already) {
    return 'このアプリの使用権が別の実行から残っているため、期限が切れるまで待ってから、もう一度生成してください。';
  }
  const who = [details.kind, details.holder].filter(Boolean).join(' / ');
  const suffix = who ? `（いま: ${who}）` : '';
  return `GPU を他の作業が使っているため、生成を始めていません${suffix}。空いてから、もう一度生成してください。`;
}

export class GpuBusyError extends Error {
  constructor(details = {}) {
    super(formatGpuBusyMessage(details));
    this.name = 'GpuBusyError';
    this.statusCode = 409;
    this.code = 'gpu_busy';
    this.details = details;
  }
}

export function leaseBody(payload) {
  if (payload == null || typeof payload !== 'object') return {};
  const { token: _token, ...rest } = payload;
  return rest;
}

export function postJson(url, payload, options = {}) {
  const target = new URL(url);
  const client = target.protocol === 'https:' ? https : http;
  const body = JSON.stringify(payload ?? {});
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    let connectTimer;
    let requestTimer;
    let connected = false;
    const request = client.request(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Connection: 'close',
      },
      agent: false,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      response.on('error', (error) => {
        clearTimeout(connectTimer);
        clearTimeout(requestTimer);
        reject(error);
      });
      response.on('end', () => {
        clearTimeout(connectTimer);
        clearTimeout(requestTimer);
        const text = Buffer.concat(chunks).toString('utf8');
        let data = {};
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            data = { error: 'invalid json' };
          }
        }
        resolve({ status: response.statusCode, data: data && typeof data === 'object' ? data : {} });
      });
    });

    request.on('socket', (socket) => {
      if (!socket.connecting) {
        connected = true;
        return;
      }
      connectTimer = setTimeout(() => {
        const error = new Error(`GPU 使用権の受付へ接続できませんでした（${connectTimeoutMs}ms）`);
        error.code = 'LEASE_CONNECT_TIMEOUT';
        request.destroy(error);
      }, connectTimeoutMs);
      socket.once(target.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
        connected = true;
        clearTimeout(connectTimer);
      });
    });

    request.on('error', (error) => {
      clearTimeout(connectTimer);
      clearTimeout(requestTimer);
      if (!connected && error && !UNREACHABLE_CODES.has(error.code) && error.code === 'ECONNRESET') {
        error.code = 'LEASE_CONNECT_TIMEOUT';
      }
      reject(error);
    });

    requestTimer = setTimeout(() => {
      const error = new Error(`GPU 使用権の受付が応答しませんでした（${requestTimeoutMs}ms）`);
      error.code = connected ? 'LEASE_REQUEST_TIMEOUT' : 'LEASE_CONNECT_TIMEOUT';
      request.destroy(error);
    }, requestTimeoutMs);

    request.write(body);
    request.end();
  });
}

export function createLeaseSession(options = {}) {
  const config = { ...leaseConfig(options.env ?? process.env), ...options };
  const request = options.request ?? ((path, payload, timeouts) => postJson(
    `${config.url}${path}`,
    payload,
    {
      connectTimeoutMs: timeouts?.connectTimeoutMs ?? config.connectTimeoutMs,
      requestTimeoutMs: timeouts?.requestTimeoutMs ?? config.requestTimeoutMs,
    },
  ));

  let token = null;
  let bypassed = false;
  let needsLocalFree = false;
  let inFlight = 0;
  let acquiring = null;
  let renewTimer = null;
  let releaseTimer = null;

  function stopRenew() {
    if (renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
  }

  function cancelRelease() {
    if (releaseTimer) {
      clearTimeout(releaseTimer);
      releaseTimer = null;
    }
  }

  function startRenew() {
    if (renewTimer || !token) return;
    renewTimer = setInterval(() => {
      void renew();
    }, config.renewIntervalMs);
    if (typeof renewTimer.unref === 'function') renewTimer.unref();
  }

  function hasHolder(details) {
    return Boolean(details && String(details.holder || '').trim());
  }

  async function runLocalFree() {
    const fn = config.freeGpuMemory;
    if (typeof fn !== 'function') return false;
    try {
      const result = await fn();
      if (result && result.skipped) return false;
      return !result || result.ok !== false;
    } catch (error) {
      console.warn(`使用権なしの生成のあと、VRAM を解放できませんでした: ${error.message}`);
      return false;
    }
  }

  async function acquire({ allowLocalFree = true } = {}) {
    const payload = {
      holder: config.holder,
      kind: config.kind,
      job: config.job,
      ttl_sec: config.ttlSec,
    };
    const response = await request('/acquire', payload, {
      connectTimeoutMs: config.connectTimeoutMs,
      requestTimeoutMs: config.requestTimeoutMs,
    });
    if (response.status === 200 && response.data?.token) {
      token = String(response.data.token);
      bypassed = false;
      needsLocalFree = false;
      return 'held';
    }
    if (response.status === 200 && response.data?.already) {
      throw new GpuBusyError({
        holder: response.data.holder ?? config.holder,
        kind: response.data.kind ?? config.kind,
        expires_at: response.data.expires_at,
        already: true,
      });
    }
    if (response.status === 409) {
      const details = leaseBody(response.data);
      if (allowLocalFree && needsLocalFree && !hasHolder(details)) {
        const freed = await runLocalFree();
        if (freed) needsLocalFree = false;
        return acquire({ allowLocalFree: false });
      }
      throw new GpuBusyError(details);
    }
    const message = response.data?.error
      ? `GPU 使用権を取れませんでした: ${response.data.error}`
      : `GPU 使用権を取れませんでした（HTTP ${response.status}）`;
    const error = new Error(message);
    error.statusCode = response.status >= 400 ? response.status : 502;
    throw error;
  }

  async function renew() {
    if (!token) return;
    const current = token;
    try {
      const response = await request('/renew', { token: current }, {
        connectTimeoutMs: config.connectTimeoutMs,
        requestTimeoutMs: Math.min(config.requestTimeoutMs, 10_000),
      });
      if (response.status === 404) {
        if (token === current) {
          token = null;
          stopRenew();
        }
        console.warn('GPU 使用権の更新に失敗しました（期限切れか、すでに返されています）');
      } else if (response.status !== 200) {
        console.warn(`GPU 使用権の更新に失敗しました（HTTP ${response.status}）`);
      }
    } catch (error) {
      if (isUnreachableError(error)) {
        console.warn('GPU 使用権の受付に届かず、更新できませんでした');
        return;
      }
      console.warn(`GPU 使用権の更新に失敗しました: ${error.message}`);
    }
  }

  async function releaseNow() {
    cancelRelease();
    stopRenew();
    const current = token;
    token = null;
    bypassed = false;
    if (current) {
      needsLocalFree = false;
      try {
        await request('/release', { token: current }, {
          connectTimeoutMs: config.connectTimeoutMs,
          requestTimeoutMs: Math.min(config.requestTimeoutMs, 10_000),
        });
      } catch (error) {
        console.warn(`GPU 使用権を返せませんでした: ${isUnreachableError(error) ? '受付に届きませんでした' : error.message}`);
      }
      return;
    }
    if (!needsLocalFree) return;
    const freed = await runLocalFree();
    if (freed || typeof config.freeGpuMemory !== 'function') needsLocalFree = false;
  }

  function scheduleRelease() {
    cancelRelease();
    if (!token && !needsLocalFree) {
      bypassed = false;
      return;
    }
    if (config.releaseDelayMs === 0) {
      void releaseNow();
      return;
    }
    releaseTimer = setTimeout(() => {
      releaseTimer = null;
      if (inFlight === 0) void releaseNow();
    }, config.releaseDelayMs);
    if (typeof releaseTimer.unref === 'function') releaseTimer.unref();
  }

  async function ensureLease() {
    if (token) return;
    // 同時の生成は、先に決めた使用権なしを共有する。
    // 猶予のあいだの次の生成では、受付が戻っているかもしれないので、もう一度借りに行く。
    if (bypassed && inFlight > 0) return;
    if (!acquiring) {
      acquiring = acquire().then((result) => {
        if (result === 'held') startRenew();
        return result;
      }, (error) => {
        if (isUnreachableError(error)) {
          bypassed = true;
          console.warn('GPU 使用権の受付に届かなかったため、使用権なしで生成を進めます');
          return 'bypassed';
        }
        throw error;
      }).finally(() => {
        acquiring = null;
      });
    }
    await acquiring;
  }

  async function withLease(fn) {
    cancelRelease();
    try {
      await ensureLease();
    } catch (error) {
      if (inFlight === 0 && needsLocalFree) scheduleRelease();
      throw error;
    }
    inFlight += 1;
    if (token) startRenew();
    else needsLocalFree = true;
    try {
      return await fn();
    } finally {
      inFlight -= 1;
      if (inFlight === 0) scheduleRelease();
    }
  }

  async function dispose() {
    inFlight = 0;
    await releaseNow();
  }

  return {
    withLease,
    dispose,
    // テストと終了処理用
    inspect() {
      return { hasToken: Boolean(token), bypassed, inFlight, renewRunning: Boolean(renewTimer), needsLocalFree };
    },
    releaseNow,
  };
}

let defaultSession = null;

export function getDefaultLeaseSession() {
  defaultSession ??= createLeaseSession();
  return defaultSession;
}
