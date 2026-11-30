import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';
import { freeComfyMemoryIfIdle } from '../lib/generator.js';
import {
  createLeaseSession,
  formatGpuBusyMessage,
  GpuBusyError,
  isUnreachableError,
  leaseConfig,
  postJson,
} from '../lib/gpu-lease.js';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function unreachableError() {
  const error = new Error('connect refused');
  error.code = 'ECONNREFUSED';
  return error;
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

async function startMock(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = { invalid: raw };
        }
      }
      const entry = { method: req.method, path: req.url, body };
      requests.push(entry);
      Promise.resolve(handler(entry, { json: (status, payload) => json(res, status, payload), req, res }))
        .catch((error) => {
          if (!res.headersSent) json(res, 500, { error: error.message });
        });
    });
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => close(server),
  };
}

const sessions = [];

function session(options) {
  const created = createLeaseSession(options);
  sessions.push(created);
  return created;
}

after(async () => {
  await Promise.all(sessions.map((item) => item.dispose()));
});

test('leaseConfig の既定値', () => {
  const config = leaseConfig({});
  assert.equal(config.url, 'http://192.168.10.119:8091');
  assert.equal(config.holder, 'kisekae3');
  assert.equal(config.kind, 'comfy');
  assert.equal(config.job, 'generate');
  assert.equal(config.ttlSec, 180);
  assert.equal(config.connectTimeoutMs, 4000);
  assert.equal(config.renewIntervalMs, 60_000);
  assert.equal(config.releaseDelayMs, 8000);
});

test('leaseConfig は URL の末尾スラッシュを除く', () => {
  const config = leaseConfig({
    GPU_LEASE_URL: 'http://example.invalid:8091/',
    GPU_LEASE_HOLDER: 'kisekae3-test',
    GPU_LEASE_TIMEOUT_MS: '2500',
    GPU_LEASE_RELEASE_DELAY_MS: '0',
  });
  assert.equal(config.url, 'http://example.invalid:8091');
  assert.equal(config.holder, 'kisekae3-test');
  assert.equal(config.connectTimeoutMs, 2500);
  assert.equal(config.releaseDelayMs, 0);
});

test('待ちメッセージは持ち主と kind を出す', () => {
  assert.equal(
    formatGpuBusyMessage({ holder: '@raspberrypi2/opencode', kind: 'strata' }),
    'GPU を他の作業が使っているため、生成を始めていません（いま: strata / @raspberrypi2/opencode）。空いてから、もう一度生成してください。',
  );
  assert.match(formatGpuBusyMessage({ already: true }), /別の実行/);
});

test('200 なら借りて実行し、キューが空になったら返す', async () => {
  const mock = await startMock((entry, http) => {
    if (entry.path === '/acquire') {
      return http.json(200, { token: 'secret-token-1', holder: 'kisekae3', kind: 'comfy', expires_at: 1 });
    }
    if (entry.path === '/release') return http.json(200, { released: true, kind: 'comfy' });
    http.json(404, { error: 'not found' });
  });
  try {
    const lease = session({
      url: mock.url,
      releaseDelayMs: 0,
      renewIntervalMs: 60_000,
    });
    const result = await lease.withLease(async () => {
      assert.equal(lease.inspect().hasToken, true);
      assert.equal(lease.inspect().inFlight, 1);
      return 'ok';
    });
    assert.equal(result, 'ok');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(lease.inspect().hasToken, false);
    assert.equal(mock.requests.length, 2);
    assert.equal(mock.requests[0].path, '/acquire');
    assert.deepEqual(mock.requests[0].body, {
      holder: 'kisekae3',
      kind: 'comfy',
      job: 'generate',
      ttl_sec: 180,
    });
    assert.equal(mock.requests[1].path, '/release');
    assert.equal(mock.requests[1].body.token, 'secret-token-1');
  } finally {
    await mock.close();
  }
});

test('409 なら生成を始めず、token を持たない', async () => {
  let ran = false;
  const mock = await startMock((entry, http) => {
    if (entry.path === '/acquire') {
      return http.json(409, {
        holder: '@raspberrypi2/opencode',
        kind: 'strata',
        expires_at: 1_800_000_000,
        queue: [{ holder: 'kisekae3', kind: 'comfy' }],
        blocked_by: ['strata-loaded'],
      });
    }
    http.json(500, { error: 'unexpected' });
  });
  try {
    const lease = session({ url: mock.url, releaseDelayMs: 0 });
    await assert.rejects(
      () => lease.withLease(async () => {
        ran = true;
      }),
      (error) => {
        assert.equal(error instanceof GpuBusyError, true);
        assert.equal(error.statusCode, 409);
        assert.equal(error.code, 'gpu_busy');
        assert.match(error.message, /strata \/ @raspberrypi2\/opencode/);
        assert.equal(error.details.holder, '@raspberrypi2/opencode');
        return true;
      },
    );
    assert.equal(ran, false);
    assert.equal(lease.inspect().hasToken, false);
    assert.equal(mock.requests.some((item) => item.path === '/release'), false);
  } finally {
    await mock.close();
  }
});

test('受付に届かなければ使用権なしで進める', async () => {
  const lease = session({
    url: 'http://127.0.0.1:1',
    connectTimeoutMs: 200,
    requestTimeoutMs: 400,
    releaseDelayMs: 0,
  });
  let during = null;
  const result = await lease.withLease(async () => {
    during = lease.inspect();
    return 'went';
  });
  assert.equal(result, 'went');
  assert.equal(during.bypassed, true);
  assert.equal(during.hasToken, false);
  assert.equal(lease.inspect().hasToken, false);
});

test('接続後に応答がなければ生成を始めない', async () => {
  const server = http.createServer(() => {
    // つながるが、応答しない
  });
  const port = await listen(server);
  let ran = false;
  try {
    const lease = session({
      url: `http://127.0.0.1:${port}`,
      connectTimeoutMs: 200,
      requestTimeoutMs: 250,
      releaseDelayMs: 0,
    });
    await assert.rejects(
      () => lease.withLease(async () => {
        ran = true;
      }),
      (error) => {
        assert.equal(isUnreachableError(error), false);
        assert.equal(error.code, 'LEASE_REQUEST_TIMEOUT');
        return true;
      },
    );
    assert.equal(ran, false);
  } finally {
    server.closeAllConnections?.();
    await close(server);
  }
});

test('連続する生成は1つの使用権を共有し、隙間では返さない', async () => {
  const mock = await startMock((entry, http) => {
    if (entry.path === '/acquire') {
      return http.json(200, { token: 'shared-token', holder: 'kisekae3', kind: 'comfy' });
    }
    if (entry.path === '/release') return http.json(200, { released: true });
    if (entry.path === '/renew') return http.json(200, { holder: 'kisekae3', kind: 'comfy' });
    http.json(404, { error: 'not found' });
  });
  try {
    const lease = session({ url: mock.url, releaseDelayMs: 80, renewIntervalMs: 60_000 });
    await lease.withLease(async () => 'one');
    assert.equal(lease.inspect().hasToken, true);
    await lease.withLease(async () => 'two');
    assert.equal(mock.requests.filter((item) => item.path === '/acquire').length, 1);
    assert.equal(mock.requests.filter((item) => item.path === '/release').length, 0);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(mock.requests.filter((item) => item.path === '/release').length, 1);
    assert.equal(mock.requests.find((item) => item.path === '/release').body.token, 'shared-token');
  } finally {
    await mock.close();
  }
});

test('同時の生成も acquire は1回で、両方終わるまで返さない', async () => {
  const mock = await startMock((entry, http) => {
    if (entry.path === '/acquire') {
      return http.json(200, { token: 'concurrent-token', holder: 'kisekae3', kind: 'comfy' });
    }
    if (entry.path === '/release') return http.json(200, { released: true });
    http.json(404, { error: 'not found' });
  });
  try {
    const lease = session({ url: mock.url, releaseDelayMs: 0, renewIntervalMs: 60_000 });
    let mid = 0;
    await Promise.all([
      lease.withLease(async () => {
        mid += 1;
        await new Promise((resolve) => setTimeout(resolve, 40));
        return 'a';
      }),
      lease.withLease(async () => {
        mid += 1;
        await new Promise((resolve) => setTimeout(resolve, 40));
        return 'b';
      }),
    ]);
    assert.equal(mid, 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(mock.requests.filter((item) => item.path === '/acquire').length, 1);
    assert.equal(mock.requests.filter((item) => item.path === '/release').length, 1);
  } finally {
    await mock.close();
  }
});

test('生成中は一定間隔で renew する', async () => {
  const mock = await startMock((entry, http) => {
    if (entry.path === '/acquire') {
      return http.json(200, { token: 'renew-token', holder: 'kisekae3', kind: 'comfy' });
    }
    if (entry.path === '/renew') return http.json(200, { holder: 'kisekae3', kind: 'comfy' });
    if (entry.path === '/release') return http.json(200, { released: true });
    http.json(404, { error: 'not found' });
  });
  try {
    const lease = session({ url: mock.url, releaseDelayMs: 0, renewIntervalMs: 40 });
    await lease.withLease(async () => {
      await new Promise((resolve) => setTimeout(resolve, 130));
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const renews = mock.requests.filter((item) => item.path === '/renew');
    assert.ok(renews.length >= 2, `renew が足りません: ${renews.length}`);
    assert.ok(renews.every((item) => item.body.token === 'renew-token'));
  } finally {
    await mock.close();
  }
});

test('生成が失敗しても使用権を返す', async () => {
  const mock = await startMock((entry, http) => {
    if (entry.path === '/acquire') {
      return http.json(200, { token: 'error-token', holder: 'kisekae3', kind: 'comfy' });
    }
    if (entry.path === '/release') return http.json(200, { released: true });
    http.json(404, { error: 'not found' });
  });
  try {
    const lease = session({ url: mock.url, releaseDelayMs: 0 });
    await assert.rejects(
      () => lease.withLease(async () => {
        throw new Error('boom');
      }),
      /boom/,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(mock.requests.filter((item) => item.path === '/release').length, 1);
    assert.equal(mock.requests.find((item) => item.path === '/release').body.token, 'error-token');
  } finally {
    await mock.close();
  }
});

test('already で token が無いときは生成しない', async () => {
  let ran = false;
  const mock = await startMock((entry, http) => {
    if (entry.path === '/acquire') {
      return http.json(200, { already: true, holder: 'kisekae3', kind: 'comfy', expires_at: 1 });
    }
    http.json(500, { error: 'unexpected' });
  });
  try {
    const lease = session({ url: mock.url, releaseDelayMs: 0 });
    await assert.rejects(() => lease.withLease(async () => {
      ran = true;
    }), GpuBusyError);
    assert.equal(ran, false);
  } finally {
    await mock.close();
  }
});

test('postJson の失敗は token をメッセージに含めない', async () => {
  const error = new Error('connect failed');
  error.code = 'ECONNREFUSED';
  assert.equal(isUnreachableError(error), true);
  const lease = session({
    url: 'http://127.0.0.1:1',
    connectTimeoutMs: 200,
    requestTimeoutMs: 400,
    releaseDelayMs: 0,
  });
  const messages = [];
  const orig = console.warn;
  console.warn = (message) => messages.push(String(message));
  try {
    await lease.withLease(async () => {});
  } finally {
    console.warn = orig;
  }
  assert.ok(messages.length > 0);
  assert.ok(messages.every((message) => !/secret-token|renew-token|shared-token/i.test(message)));
  assert.doesNotMatch(JSON.stringify(lease.inspect()), /secret-token/);
});

test('postJson は JSON を POST する', async () => {
  const mock = await startMock((entry, http) => http.json(200, { ok: true }));
  try {
    const response = await postJson(`${mock.url}/acquire`, { holder: 'kisekae3', kind: 'comfy' }, {
      connectTimeoutMs: 400,
      requestTimeoutMs: 800,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.data, { ok: true });
    assert.equal(mock.requests[0].method, 'POST');
    assert.deepEqual(mock.requests[0].body, { holder: 'kisekae3', kind: 'comfy' });
  } finally {
    await mock.close();
  }
});

test('使用権なしの生成が終わったら、待ちのあとで VRAM を解放する', async () => {
  const frees = [];
  const lease = session({
    request: async () => {
      throw unreachableError();
    },
    releaseDelayMs: 30,
    freeGpuMemory: async () => {
      frees.push(Date.now());
      return { ok: true };
    },
  });
  await lease.withLease(async () => 'went');
  assert.equal(frees.length, 0);
  assert.equal(lease.inspect().needsLocalFree, true);
  await delay(60);
  assert.equal(frees.length, 1);
  assert.equal(lease.inspect().needsLocalFree, false);
  assert.equal(lease.inspect().bypassed, false);
});

test('使用権なしの連続生成では、あいだで VRAM を解放しない', async () => {
  const frees = [];
  const lease = session({
    request: async () => {
      throw unreachableError();
    },
    releaseDelayMs: 50,
    freeGpuMemory: async () => {
      frees.push(Date.now());
      return { ok: true };
    },
  });
  await lease.withLease(async () => 'one');
  await lease.withLease(async () => 'two');
  assert.equal(frees.length, 0);
  await delay(90);
  assert.equal(frees.length, 1);
});

test('使用権ありの生成ではローカルの /free を呼ばない', async () => {
  const mock = await startMock((entry, http) => {
    if (entry.path === '/acquire') {
      return http.json(200, { token: 'held-token', holder: 'kisekae3', kind: 'comfy' });
    }
    if (entry.path === '/release') return http.json(200, { released: true });
    http.json(404, { error: 'not found' });
  });
  const frees = [];
  try {
    const lease = session({
      url: mock.url,
      releaseDelayMs: 0,
      freeGpuMemory: async () => {
        frees.push(1);
        return { ok: true };
      },
    });
    await lease.withLease(async () => 'ok');
    await delay(20);
    assert.equal(frees.length, 0);
    assert.equal(mock.requests.filter((item) => item.path === '/release').length, 1);
  } finally {
    await mock.close();
  }
});

test('使用権なしの生成が失敗しても VRAM を解放する', async () => {
  const frees = [];
  const lease = session({
    request: async () => {
      throw unreachableError();
    },
    releaseDelayMs: 0,
    freeGpuMemory: async () => {
      frees.push(1);
      return { ok: true };
    },
  });
  await assert.rejects(() => lease.withLease(async () => {
    throw new Error('boom');
  }), /boom/);
  await delay(20);
  assert.equal(frees.length, 1);
});

test('VRAM 解放の失敗は生成を失敗にしない', async () => {
  const lease = session({
    request: async () => {
      throw unreachableError();
    },
    releaseDelayMs: 0,
    freeGpuMemory: async () => {
      throw new Error('free failed');
    },
  });
  const messages = [];
  const orig = console.warn;
  console.warn = (message) => messages.push(String(message));
  try {
    const result = await lease.withLease(async () => 'ok');
    await delay(20);
    assert.equal(result, 'ok');
    assert.ok(messages.some((message) => /VRAM を解放できませんでした/.test(message)));
  } finally {
    console.warn = orig;
  }
});

test('受付が戻って holder なしの 409 なら、解放してから借り直す', async () => {
  let acquires = 0;
  const frees = [];
  const requests = [];
  const lease = session({
    releaseDelayMs: 40,
    request: async (path, payload) => {
      requests.push({ path, payload });
      if (path === '/acquire') {
        acquires += 1;
        if (acquires === 1) throw unreachableError();
        if (acquires === 2) {
          return {
            status: 409,
            data: { holder: null, kind: null, blocked_by: ['vram'], queue: [] },
          };
        }
        return { status: 200, data: { token: 'after-free-token', holder: 'kisekae3', kind: 'comfy' } };
      }
      if (path === '/release') return { status: 200, data: { released: true } };
      return { status: 404, data: { error: 'not found' } };
    },
    freeGpuMemory: async () => {
      frees.push(acquires);
      return { ok: true };
    },
  });
  await lease.withLease(async () => 'bypass');
  const result = await lease.withLease(async () => {
    assert.equal(lease.inspect().hasToken, true);
    return 'held';
  });
  assert.equal(result, 'held');
  assert.equal(acquires, 3);
  assert.equal(frees.length, 1);
  assert.equal(frees[0], 2);
  await delay(70);
  assert.equal(frees.length, 1);
  assert.equal(requests.filter((item) => item.path === '/release').length, 1);
  assert.equal(requests.find((item) => item.path === '/release').payload.token, 'after-free-token');
});

test('持ち主がいる 409 では、残ったモデルを外して借り直さない', async () => {
  const frees = [];
  let acquires = 0;
  let ran = false;
  const lease = session({
    releaseDelayMs: 40,
    request: async (path) => {
      if (path === '/acquire') {
        acquires += 1;
        if (acquires === 1) throw unreachableError();
        return {
          status: 409,
          data: { holder: 'verify-29', kind: 'strata', blocked_by: ['strata-loaded', 'vram'] },
        };
      }
      return { status: 500, data: { error: 'unexpected' } };
    },
    freeGpuMemory: async () => {
      frees.push(1);
      return { ok: true };
    },
  });
  await lease.withLease(async () => 'gone');
  await assert.rejects(
    () => lease.withLease(async () => {
      ran = true;
    }),
    GpuBusyError,
  );
  assert.equal(ran, false);
  assert.equal(acquires, 2);
  assert.equal(frees.length, 0);
  await delay(70);
  assert.equal(frees.length, 1);
});

test('freeComfyMemoryIfIdle はキューが空のときだけ /free する', async () => {
  const mock = await startMock((entry, http) => {
    if (entry.path === '/queue') {
      return http.json(200, { queue_running: [], queue_pending: [] });
    }
    if (entry.path === '/free') {
      assert.deepEqual(entry.body, { unload_models: true, free_memory: true });
      return http.json(200, {});
    }
    http.json(404, { error: 'not found' });
  });
  try {
    const result = await freeComfyMemoryIfIdle({ baseUrl: mock.url });
    assert.deepEqual(result, { ok: true });
    assert.equal(mock.requests[0].method, 'GET');
    assert.equal(mock.requests[0].path, '/queue');
    assert.equal(mock.requests[1].method, 'POST');
    assert.equal(mock.requests[1].path, '/free');
  } finally {
    await mock.close();
  }
});

test('freeComfyMemoryIfIdle はキューに仕事があると /free しない', async () => {
  const mock = await startMock((entry, http) => {
    if (entry.path === '/queue') {
      return http.json(200, { queue_running: [['job']], queue_pending: [] });
    }
    http.json(500, { error: 'unexpected' });
  });
  const messages = [];
  const orig = console.warn;
  console.warn = (message) => messages.push(String(message));
  try {
    const result = await freeComfyMemoryIfIdle({ baseUrl: mock.url });
    assert.deepEqual(result, { skipped: 'queue-busy' });
    assert.equal(mock.requests.some((item) => item.path === '/free'), false);
    assert.ok(messages.some((message) => /キューが空でない/.test(message)));
  } finally {
    console.warn = orig;
    await mock.close();
  }
});

test('freeComfyMemoryIfIdle の失敗は投げない', async () => {
  const mock = await startMock((entry, http) => {
    if (entry.path === '/queue') {
      return http.json(200, { queue_running: [], queue_pending: [] });
    }
    if (entry.path === '/free') return http.json(500, { error: 'nope' });
    http.json(404, { error: 'not found' });
  });
  const messages = [];
  const orig = console.warn;
  console.warn = (message) => messages.push(String(message));
  try {
    const result = await freeComfyMemoryIfIdle({ baseUrl: mock.url });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'HTTP 500');
    assert.ok(messages.some((message) => /\/free/.test(message)));
  } finally {
    console.warn = orig;
    await mock.close();
  }
});

