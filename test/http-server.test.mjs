import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { assetVersionFromStat } from '../lib/http-send.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TINY_JPEG = Buffer.from(
  'ffd8ffe000104a46494600010100000100010000ffdb004300100b0c0e0c0a100e0d0e1211101318281a181616183123251e283a333d3c3933383740485c4e404457453738506d51575f626768673e4d71797064785c656763ffc0000b080001000101011100ffc4001f0000010501010101010100000000000000000102030405060708090a0bffc400b5100002010303020403050504040000017d01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9faffda00080001000100003f00fb2e9e003fffd9',
  'hex',
);

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else fs.copyFileSync(from, to);
  }
}

function request(port, urlPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function decoded(res) {
  const encoding = res.headers['content-encoding'];
  if (encoding === 'gzip') return zlib.gunzipSync(res.body);
  return res.body;
}

async function startServer() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kisekae3-http-'));
  copyTree(path.join(ROOT, 'lib'), path.join(root, 'lib'));
  copyTree(path.join(ROOT, 'public'), path.join(root, 'public'));
  fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(root, 'server.js'));
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(root, 'package.json'));
  fs.copyFileSync(
    path.join(ROOT, 'image_flux2_klein_image_edit_9b_distilled.json'),
    path.join(root, 'image_flux2_klein_image_edit_9b_distilled.json'),
  );

  const store = path.join(root, 'store');
  fs.mkdirSync(path.join(store, 'characters'), { recursive: true });
  fs.mkdirSync(path.join(store, 'clothes'), { recursive: true });
  fs.mkdirSync(path.join(store, 'generated', 'chara1'), { recursive: true });
  fs.writeFileSync(path.join(store, 'characters', 'chara1.jpg'), TINY_JPEG);
  fs.writeFileSync(path.join(store, 'clothes', 'd1.jpg'), TINY_JPEG);
  fs.writeFileSync(path.join(store, 'clothes', 'd2.jpg'), TINY_JPEG);
  fs.writeFileSync(
    path.join(store, 'generated', 'chara1', 'd1__2026-12-01T00-00-00-000-abcd1234.png'),
    TINY_JPEG,
  );

  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn('node', ['server.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), GENERATOR: 'mock' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const started = Date.now();
  while (Date.now() - started < 8000) {
    if (child.exitCode != null) {
      throw new Error(`server exited early: ${output}`);
    }
    try {
      const res = await request(port, '/');
      if (res.status) {
        return { root, port, child, store, output: () => output };
      }
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  child.kill('SIGTERM');
  throw new Error(`server did not start: ${output}`);
}

function stopServer(ctx) {
  return new Promise((resolve) => {
    if (!ctx?.child || ctx.child.exitCode != null) {
      if (ctx?.root) fs.rmSync(ctx.root, { recursive: true, force: true });
      resolve();
      return;
    }
    ctx.child.on('exit', () => {
      fs.rmSync(ctx.root, { recursive: true, force: true });
      resolve();
    });
    ctx.child.kill('SIGTERM');
    setTimeout(() => {
      if (ctx.child.exitCode == null) ctx.child.kill('SIGKILL');
    }, 2000).unref();
  });
}

let ctx;

test('before: start isolated server', async () => {
  ctx = await startServer();
});

test('HTML/JS/CSS/JSON は gzip され、Vary: Accept-Encoding が付く', async () => {
  for (const urlPath of ['/', '/style.css', '/app.js', '/api/catalog']) {
    const res = await request(ctx.port, urlPath, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(res.status, 200, urlPath);
    assert.equal(res.headers['content-encoding'], 'gzip', urlPath);
    assert.match(String(res.headers.vary || ''), /accept-encoding/i, urlPath);
    const body = decoded(res);
    assert.ok(body.length > 0, urlPath);
    assert.ok(res.body.length < body.length || body.length < 256, urlPath);
    if (urlPath === '/api/catalog') {
      const catalog = JSON.parse(body.toString('utf8'));
      const generated = catalog.characters[0].generated;
      assert.ok(Array.isArray(generated.d1));
      assert.equal(generated.d1.length, 1);
      assert.equal(generated.d2, undefined);
      assert.equal('d2' in generated, false);
    }
    if (urlPath === '/') {
      const html = body.toString('utf8');
      assert.match(html, /src="\/app\.js\?v=[^"]+"/);
      assert.match(html, /href="\/style\.css\?v=[^"]+"/);
      assert.match(html, /src="\/image-switch\.js\?v=[^"]+"\s+defer/);
      assert.match(html, /src="\/outfit-swipe\.js\?v=[^"]+"\s+defer/);
      assert.match(html, /src="\/character-slideshow\.js\?v=[^"]+"\s+defer/);
      assert.match(html, /src="\/clothes-sort\.js\?v=[^"]+"\s+defer/);
      assert.match(html, /src="\/app\.js\?v=[^"]+"\s+defer/);
    }
  }
});

test('gzip を受け付けないときは生のまま送る', async () => {
  const res = await request(ctx.port, '/app.js');
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-encoding'], undefined);
  assert.match(res.body.toString('utf8'), /function /);
});

test('画像と /thumb/ は圧縮しない', async () => {
  const headers = { 'accept-encoding': 'gzip' };
  const original = await request(ctx.port, '/store/characters/chara1.jpg', { headers });
  assert.equal(original.status, 200);
  assert.equal(original.headers['content-encoding'], undefined);
  assert.match(original.headers['content-type'], /image\/jpeg/);
  assert.equal(original.body.equals(TINY_JPEG), true);

  const thumb = await request(ctx.port, '/thumb/characters/chara1.jpg', { headers });
  assert.equal(thumb.status, 200);
  assert.equal(thumb.headers['content-encoding'], undefined);
  assert.match(thumb.headers['content-type'], /^image\//);
});

test('小さい JSON は gzip しない', async () => {
  const res = await request(ctx.port, '/api/missing-route-for-tiny', {
    headers: { 'accept-encoding': 'gzip' },
  });
  assert.equal(res.status, 404);
  assert.equal(res.headers['content-encoding'], undefined);
  assert.match(String(res.headers.vary || ''), /accept-encoding/i);
  const body = JSON.parse(res.body.toString('utf8'));
  assert.equal(body.error, 'not found');
  assert.ok(res.body.length < 256);
});

test('JS/CSS は ETag と Last-Modified があり、再検証で 304 になる', async () => {
  const first = await request(ctx.port, '/app.js', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(first.status, 200);
  assert.ok(first.headers.etag);
  assert.ok(first.headers['last-modified']);
  assert.equal(first.headers['cache-control'], 'no-cache');

  const again = await request(ctx.port, '/app.js', {
    headers: {
      'accept-encoding': 'gzip',
      'if-none-match': first.headers.etag,
    },
  });
  assert.equal(again.status, 304);
  assert.equal(again.headers.etag, first.headers.etag);
  assert.equal(again.body.length, 0);

  const byDate = await request(ctx.port, '/style.css', {
    headers: { 'if-modified-since': first.headers['last-modified'] },
  });
  // style.css も public なので Last-Modified がある。同じ時刻なら 304
  const css = await request(ctx.port, '/style.css');
  const ims = await request(ctx.port, '/style.css', {
    headers: { 'if-modified-since': css.headers['last-modified'] },
  });
  assert.equal(ims.status, 304);
  void byDate;
});

test('index.html は no-cache。バージョン一致の JS は長期キャッシュ、不一致は再検証', async () => {
  const page = await request(ctx.port, '/', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(page.headers['cache-control'], 'no-cache');
  assert.ok(page.headers.etag);
  const html = decoded(page).toString('utf8');
  const match = html.match(/src="(\/app\.js\?v=[^"]+)"/);
  assert.ok(match, html);
  const versioned = match[1];
  const currentV = new URL(versioned, 'http://localhost').searchParams.get('v');

  const cached = await request(ctx.port, versioned, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(cached.status, 200);
  assert.equal(cached.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.ok(cached.headers.etag);

  const stale = await request(ctx.port, '/app.js?v=not-the-current-version', {
    headers: { 'accept-encoding': 'gzip' },
  });
  assert.equal(stale.status, 200);
  assert.equal(stale.headers['cache-control'], 'no-cache');
  assert.equal(zlib.gunzipSync(stale.body).equals(zlib.gunzipSync(cached.body)), true);
  assert.equal(currentV, requestVersionFromIndex(html));

  const again = await request(ctx.port, '/', {
    headers: {
      'accept-encoding': 'gzip',
      'if-none-match': page.headers.etag,
    },
  });
  assert.equal(again.status, 304);
});

function requestVersionFromIndex(html) {
  const match = html.match(/src="\/app\.js\?v=([^"]+)"/);
  return match ? match[1] : null;
}

test('/api/catalog は fingerprint の ETag と 304、Cache-Control は no-cache', async () => {
  const first = await request(ctx.port, '/api/catalog', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(first.status, 200);
  assert.equal(first.headers['cache-control'], 'no-cache');
  assert.ok(first.headers.etag);
  assert.match(String(first.headers.vary || ''), /accept-encoding/i);

  const again = await request(ctx.port, '/api/catalog', {
    headers: {
      'accept-encoding': 'gzip',
      'if-none-match': first.headers.etag,
    },
  });
  assert.equal(again.status, 304);
  assert.equal(again.headers.etag, first.headers.etag);
  assert.equal(again.body.length, 0);

  const plain = await request(ctx.port, '/api/catalog');
  assert.notEqual(plain.headers.etag, first.headers.etag);
  const plainAgain = await request(ctx.port, '/api/catalog', {
    headers: { 'if-none-match': plain.headers.etag },
  });
  assert.equal(plainAgain.status, 304);

  fs.writeFileSync(
    path.join(ctx.store, 'generated', 'chara1', 'd2__2026-12-01T00-00-00-000-ffff9999.png'),
    TINY_JPEG,
  );
  const updated = await request(ctx.port, '/api/catalog', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(updated.status, 200);
  assert.notEqual(updated.headers.etag, first.headers.etag);
  const catalog = JSON.parse(decoded(updated).toString('utf8'));
  assert.equal(catalog.characters[0].generated.d2.length, 1);
});

test('/store/ 画像は ETag と 304 があり、?v= 一致時だけ長期キャッシュする', async () => {
  const headers = { 'accept-encoding': 'gzip' };
  const files = [
    ['/store/characters/chara1.jpg', path.join(ctx.store, 'characters', 'chara1.jpg')],
    ['/store/clothes/d1.jpg', path.join(ctx.store, 'clothes', 'd1.jpg')],
    ['/store/generated/chara1/d1__2026-12-01T00-00-00-000-abcd1234.png', path.join(ctx.store, 'generated', 'chara1', 'd1__2026-12-01T00-00-00-000-abcd1234.png')],
  ];
  for (const [urlPath, file] of files) {
    const first = await request(ctx.port, urlPath, { headers });
    assert.equal(first.status, 200, urlPath);
    assert.equal(first.headers['content-encoding'], undefined, urlPath);
    assert.ok(first.headers.etag, urlPath);
    assert.ok(first.headers['last-modified'], urlPath);
    const cacheControl = first.headers['cache-control'];
    assert.equal(cacheControl == null || !/max-age/i.test(cacheControl), true, urlPath);
    assert.equal(first.body.equals(TINY_JPEG), true, urlPath);

    const again = await request(ctx.port, urlPath, {
      headers: { ...headers, 'if-none-match': first.headers.etag },
    });
    assert.equal(again.status, 304, urlPath);
    assert.equal(again.body.length, 0, urlPath);

    const version = assetVersionFromStat(fs.statSync(file));
    const versioned = await request(ctx.port, `${urlPath}?v=${version}`, { headers });
    assert.equal(versioned.status, 200, urlPath);
    assert.equal(versioned.headers['cache-control'], 'private, max-age=31536000, immutable', urlPath);

    const stale = await request(ctx.port, `${urlPath}?v=not-the-current-version`, { headers });
    assert.equal(stale.status, 200, urlPath);
    const staleCache = stale.headers['cache-control'];
    assert.equal(staleCache == null || !/max-age/i.test(staleCache), true, urlPath);
  }
});

test('/thumb/ は元画像の ?v= が一致するときだけ長期キャッシュし、フォールバックは no-store', async () => {
  const source = path.join(ctx.store, 'characters', 'chara1.jpg');
  const sourceVersion = assetVersionFromStat(fs.statSync(source));
  const bare = await request(ctx.port, '/thumb/characters/chara1.jpg');
  assert.equal(bare.status, 200);
  const bareCache = bare.headers['cache-control'];
  assert.equal(bareCache == null || !/max-age/i.test(bareCache), true);
  assert.ok(bare.headers.etag);
  assert.ok(bare.headers['last-modified']);
  assert.equal(bare.headers['content-encoding'], undefined);
  assert.match(bare.headers['content-type'], /image\/webp/);

  const again = await request(ctx.port, '/thumb/characters/chara1.jpg', {
    headers: { 'if-none-match': bare.headers.etag },
  });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);

  const versioned = await request(ctx.port, `/thumb/characters/chara1.jpg?v=${sourceVersion}`);
  assert.equal(versioned.status, 200);
  assert.equal(versioned.headers['cache-control'], 'private, max-age=31536000, immutable');
  assert.equal(versioned.headers.etag, bare.headers.etag);

  const thumbFile = path.join(ctx.store, 'thumbs', 'characters', 'chara1.jpg.webp');
  const thumbVersion = assetVersionFromStat(fs.statSync(thumbFile));
  if (thumbVersion !== sourceVersion) {
    const wrong = await request(ctx.port, `/thumb/characters/chara1.jpg?v=${thumbVersion}`);
    assert.equal(wrong.status, 200);
    const wrongCache = wrong.headers['cache-control'];
    assert.equal(wrongCache == null || !/max-age/i.test(wrongCache), true);
  }

  const stale = await request(ctx.port, '/thumb/characters/chara1.jpg?v=not-the-current-version');
  const staleCache = stale.headers['cache-control'];
  assert.equal(staleCache == null || !/max-age/i.test(staleCache), true);

  const catalog = JSON.parse((await request(ctx.port, '/api/catalog')).body.toString('utf8'));
  const iconUrl = catalog.characters[0].iconUrl;
  assert.match(iconUrl, /\?v=/);
  const thumbFromCatalog = iconUrl.replace('/store/', '/thumb/');
  const fromCatalog = await request(ctx.port, thumbFromCatalog);
  assert.equal(fromCatalog.status, 200);
  assert.equal(fromCatalog.headers['cache-control'], 'private, max-age=31536000, immutable');

  const broken = path.join(ctx.store, 'clothes', 'broken.jpg');
  fs.writeFileSync(broken, 'not-a-real-jpeg');
  const brokenVersion = assetVersionFromStat(fs.statSync(broken));
  const fallback = await request(ctx.port, `/thumb/clothes/broken.jpg?v=${brokenVersion}`);
  assert.equal(fallback.status, 200);
  assert.equal(fallback.headers['cache-control'], 'no-store');
  assert.ok(fallback.headers.etag);
  assert.equal(fallback.body.toString(), 'not-a-real-jpeg');

  const fallbackAgain = await request(ctx.port, `/thumb/clothes/broken.jpg?v=${brokenVersion}`, {
    headers: { 'if-none-match': fallback.headers.etag },
  });
  assert.equal(fallbackAgain.status, 304);
  assert.equal(fallbackAgain.headers['cache-control'], 'no-store');
  assert.equal(fallbackAgain.body.length, 0);
});

test('/display/ はキャラ画面用 2 段目。?v= 一致時だけ長期キャッシュし、フォールバックは no-store', async () => {
  const source = path.join(ctx.store, 'clothes', 'd2.jpg');
  const sourceVersion = assetVersionFromStat(fs.statSync(source));
  const bare = await request(ctx.port, '/display/clothes/d2.jpg');
  assert.equal(bare.status, 200);
  const bareCache = bare.headers['cache-control'];
  assert.equal(bareCache == null || !/max-age/i.test(bareCache), true);
  assert.match(bare.headers['content-type'], /image\/webp/);
  assert.ok(bare.headers.etag);
  assert.ok(bare.headers['last-modified']);
  assert.equal(bare.headers['content-encoding'], undefined);

  // display 変種のキャッシュは thumb と別ファイル
  assert.ok(fs.existsSync(path.join(ctx.store, 'thumbs', 'clothes', 'd2.jpg@display.webp')));
  assert.equal(fs.existsSync(path.join(ctx.store, 'thumbs', 'clothes', 'd2.jpg.webp')), false);

  const again = await request(ctx.port, '/display/clothes/d2.jpg', {
    headers: { 'if-none-match': bare.headers.etag },
  });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);

  const versioned = await request(ctx.port, `/display/clothes/d2.jpg?v=${sourceVersion}`);
  assert.equal(versioned.status, 200);
  assert.equal(versioned.headers['cache-control'], 'private, max-age=31536000, immutable');
  assert.equal(versioned.headers.etag, bare.headers.etag);

  const stale = await request(ctx.port, '/display/clothes/d2.jpg?v=not-the-current-version');
  const staleCache = stale.headers['cache-control'];
  assert.equal(staleCache == null || !/max-age/i.test(staleCache), true);

  // カタログの URL (store) を display に置き換えると ?v= 一致で長期キャッシュになる
  const catalog = JSON.parse((await request(ctx.port, '/api/catalog')).body.toString('utf8'));
  const dressUrl = catalog.clothes.find((d) => d.url.includes('/clothes/d2.jpg'))?.url;
  assert.ok(dressUrl);
  const fromCatalog = await request(ctx.port, dressUrl.replace('/store/', '/display/'));
  assert.equal(fromCatalog.status, 200);
  assert.equal(fromCatalog.headers['cache-control'], 'private, max-age=31536000, immutable');

  const broken = path.join(ctx.store, 'clothes', 'broken-display.jpg');
  fs.writeFileSync(broken, 'not-a-real-jpeg');
  const brokenVersion = assetVersionFromStat(fs.statSync(broken));
  const fallback = await request(ctx.port, `/display/clothes/broken-display.jpg?v=${brokenVersion}`);
  assert.equal(fallback.status, 200);
  assert.equal(fallback.headers['cache-control'], 'no-store');
  assert.equal(fallback.body.toString(), 'not-a-real-jpeg');
});

test('/store/ 画像の Range は 206 を返し、If-Range 不一致なら全文を返す', async () => {
  const urlPath = '/store/characters/chara1.jpg';
  const full = await request(ctx.port, urlPath);
  const ranged = await request(ctx.port, urlPath, { headers: { range: 'bytes=0-3' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers['content-range'], `bytes 0-3/${full.body.length}`);
  assert.equal(ranged.body.equals(full.body.subarray(0, 4)), true);
  assert.equal(ranged.headers.etag, full.headers.etag);

  const stale = await request(ctx.port, urlPath, {
    headers: { range: 'bytes=0-3', 'if-range': '"not-the-current-etag"' },
  });
  assert.equal(stale.status, 200);
  assert.equal(stale.body.equals(full.body), true);

  const bad = await request(ctx.port, urlPath, { headers: { range: 'bytes=999999-9999999' } });
  assert.equal(bad.status, 416);
});

test('カタログの画像 URL には mtime 由来の ?v= が付き、差し替え後に変わる', async () => {
  const first = await request(ctx.port, '/api/catalog');
  const catalog = JSON.parse(first.body.toString('utf8'));
  const iconUrl = catalog.characters[0].iconUrl;
  const dressUrl = catalog.clothes[0].url;
  const generatedUrl = catalog.characters[0].generated.d1[0].url;
  for (const url of [iconUrl, dressUrl, generatedUrl]) {
    assert.match(url, /^\/store\/.+\?v=[0-9a-f]+-[0-9a-f]+$/);
  }
  const iconPath = iconUrl.split('?')[0];
  const icon = await request(ctx.port, iconUrl);
  assert.equal(icon.status, 200);
  assert.equal(icon.body.equals(TINY_JPEG), true);

  const file = path.join(ctx.store, 'characters', 'chara1.jpg');
  const later = new Date(Date.now() + 2000);
  fs.utimesSync(file, later, later);
  const updated = await request(ctx.port, '/api/catalog');
  const next = JSON.parse(updated.body.toString('utf8'));
  assert.notEqual(next.characters[0].iconUrl, iconUrl);
  assert.equal(next.characters[0].iconUrl.split('?')[0], iconPath);
  assert.notEqual(updated.headers.etag, first.headers.etag);
});

test('生成はサーバー側キューに入り、完了をポーリングで取得できる', async () => {
  const payload = JSON.stringify({ character: 'chara1', dress: 'd1', force: true });
  const created = await request(ctx.port, '/api/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: payload,
  });
  assert.equal(created.status, 202);
  const createdBody = JSON.parse(created.body.toString('utf8'));
  assert.equal(createdBody.status, 'queued');
  assert.ok(createdBody.job?.id);

  const duplicate = await request(ctx.port, '/api/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: payload,
  });
  assert.equal(JSON.parse(duplicate.body.toString('utf8')).status, 'duplicate');

  let completed = null;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const res = await request(ctx.port, '/api/generation-jobs');
    assert.equal(res.status, 200);
    const snapshot = JSON.parse(res.body.toString('utf8'));
    completed = snapshot.jobs.find((job) => job.id === createdBody.job.id && job.status === 'completed');
    if (completed) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(completed, '生成ジョブが完了しませんでした');
  assert.equal(completed.result.mock, true);
  assert.match(completed.result.file, /^d1__.*\.svg$/);

  const catalog = JSON.parse((await request(ctx.port, '/api/catalog')).body.toString('utf8'));
  assert.equal(catalog.characters[0].generated.d1.length, 2);
});

test('動画を2回作ると別ファイルで残り、一覧と要約に両方出る（ループ指定も残る）', async () => {
  function payload(loop) {
    return JSON.stringify({
      character: 'chara1',
      dress: 'd1',
      file: 'd1__2026-12-01T00-00-00-000-abcd1234.png',
      loop,
    });
  }

  async function animateOnce(loop) {
    const created = await request(ctx.port, '/api/animate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload(loop),
    });
    assert.equal(created.status, 202);
    const jobId = JSON.parse(created.body.toString('utf8')).job.id;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const res = await request(ctx.port, '/api/animate-jobs');
      const snapshot = JSON.parse(res.body.toString('utf8'));
      const done = snapshot.jobs.find((job) => job.id === jobId && job.status === 'completed');
      if (done) return done;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('動画ジョブが完了しませんでした');
  }

  const first = await animateOnce(true);
  const second = await animateOnce(false);
  assert.notEqual(first.result.file, second.result.file);
  assert.equal(first.loop, true);
  assert.equal(first.result.loop, true);
  assert.equal(second.loop, false);
  assert.equal(second.result.loop, false);
  for (const file of [first.result.file, second.result.file]) {
    assert.match(file, /^d1__2026-12-01T00-00-00-000-abcd1234__.*\.mp4\.txt$/);
    assert.ok(fs.existsSync(path.join(ctx.store, 'videos', 'chara1', file)), file);
  }

  const list = JSON.parse((await request(
    ctx.port,
    `/api/videos?character=chara1&file=${encodeURIComponent('d1__2026-12-01T00-00-00-000-abcd1234.png')}`,
  )).body.toString('utf8'));
  assert.equal(list.videos.length, 2);
  assert.deepEqual(new Set(list.videos.map((video) => video.file)), new Set([first.result.file, second.result.file]));
  assert.equal(list.videos.find((video) => video.file === first.result.file)?.loop, true);
  assert.equal(list.videos.find((video) => video.file === second.result.file)?.loop, undefined);

  const summary = JSON.parse((await request(
    ctx.port,
    '/api/videos-summary?character=chara1',
  )).body.toString('utf8'));
  assert.equal(summary.byFile['d1__2026-12-01T00-00-00-000-abcd1234.png'], 2);
});

test('動画シードは指定でき、未指定なら上書きせず、別シードは重複扱いしない', async () => {
  const sourceFile = 'd1__2026-12-01T00-00-00-000-seed-test.png';
  fs.copyFileSync(
    path.join(ctx.store, 'clothes', 'd1.jpg'),
    path.join(ctx.store, 'generated', 'chara1', sourceFile),
  );
  const base = {
    character: 'chara1',
    dress: 'd1',
    file: sourceFile,
    seconds: 5,
    loop: false,
  };

  async function animate(extra = {}) {
    return request(ctx.port, '/api/animate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...base, ...extra }),
    });
  }

  async function waitDone(jobId) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const res = await request(ctx.port, '/api/animate-jobs');
      const snapshot = JSON.parse(res.body.toString('utf8'));
      const done = snapshot.jobs.find((job) => job.id === jobId && job.status === 'completed');
      if (done) return done;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('動画ジョブが完了しませんでした');
  }

  for (const seed of [-1, 1.5, 'abc', 9007199254740992]) {
    const res = await animate({ seed });
    assert.equal(res.status, 400, `seed=${seed} は拒否されるべき`);
  }

  const fixed = await animate();
  assert.equal(fixed.status, 202);
  const fixedJob = JSON.parse(fixed.body.toString('utf8')).job;
  assert.equal(fixedJob.seed, null);
  const fixedDone = await waitDone(fixedJob.id);
  assert.equal(fixedDone.result.seed, undefined);

  const first = await animate({ seed: 12345 });
  assert.equal(first.status, 202);
  const firstJob = JSON.parse(first.body.toString('utf8')).job;
  assert.equal(firstJob.seed, 12345);
  const firstDone = await waitDone(firstJob.id);
  assert.equal(firstDone.result.seed, 12345);

  const second = await animate({ seed: 67890 });
  assert.equal(second.status, 202, 'シードが違うだけなら重複扱いしない');
  const secondJob = JSON.parse(second.body.toString('utf8')).job;
  assert.equal(secondJob.seed, 67890);
  const secondDone = await waitDone(secondJob.id);
  assert.equal(secondDone.result.seed, 67890);

  const list = JSON.parse((await request(
    ctx.port,
    `/api/videos?character=chara1&file=${encodeURIComponent(sourceFile)}`,
  )).body.toString('utf8'));
  assert.equal(list.videos.length, 3);
  const byFile = new Map(list.videos.map((video) => [video.file, video]));
  assert.equal(byFile.get(fixedDone.result.file)?.seed, undefined);
  assert.equal(byFile.get(firstDone.result.file)?.seed, 12345);
  assert.equal(byFile.get(secondDone.result.file)?.seed, 67890);
});

test('サムネ動画を選んで保存し、解除するとカタログの stageVideo に反映される', async () => {
  const sourceFile = 'd1__2026-12-01T00-00-00-000-abcd1234.png';
  const list = JSON.parse((await request(
    ctx.port,
    `/api/videos?character=chara1&file=${encodeURIComponent(sourceFile)}`,
  )).body.toString('utf8'));
  assert.equal(list.videos.length, 2);
  const older = list.videos[1];
  assert.ok(older.file);

  async function catalogStageVideo() {
    const catalog = JSON.parse((await request(ctx.port, '/api/catalog')).body.toString('utf8'));
    return catalog.characters.find((c) => c.id === 'chara1')?.stageVideo?.d1;
  }
  assert.equal(await catalogStageVideo(), undefined);

  const missing = await request(ctx.port, '/api/video-selection', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ character: 'chara1', dress: 'd1', file: 'nope.mp4', sourceFile }),
  });
  assert.equal(missing.status, 404);

  const saved = await request(ctx.port, '/api/video-selection', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ character: 'chara1', dress: 'd1', file: older.file, sourceFile }),
  });
  assert.equal(saved.status, 200);
  assert.equal(await catalogStageVideo(), older.file);

  const cleared = await request(ctx.port, '/api/video-selection', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ character: 'chara1', dress: 'd1', file: null, sourceFile }),
  });
  assert.equal(cleared.status, 200);
  assert.equal(await catalogStageVideo(), undefined);
});

test('着替えなし（キャラの元画像）からも動画を作れ、服の件数には数えない', async () => {
  const payload = JSON.stringify({
    character: 'chara1',
    dress: '__character__',
    file: 'chara1.jpg',
  });

  async function animateCharacterOnce() {
    const created = await request(ctx.port, '/api/animate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    });
    assert.equal(created.status, 202);
    const jobId = JSON.parse(created.body.toString('utf8')).job.id;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const res = await request(ctx.port, '/api/animate-jobs');
      const snapshot = JSON.parse(res.body.toString('utf8'));
      const done = snapshot.jobs.find((job) => job.id === jobId && job.status === 'completed');
      if (done) return done;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('キャラ動画ジョブが完了しませんでした');
  }

  const missing = await request(ctx.port, '/api/animate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ character: 'chara1', dress: '__character__', file: 'nope.jpg' }),
  });
  assert.equal(missing.status, 404);

  const first = await animateCharacterOnce();
  const second = await animateCharacterOnce();
  assert.notEqual(first.result.file, second.result.file);
  for (const file of [first.result.file, second.result.file]) {
    assert.match(file, /^chara1__.*\.mp4\.txt$/);
    assert.ok(fs.existsSync(path.join(ctx.store, 'videos', 'chara1', file)), file);
  }

  const list = JSON.parse((await request(
    ctx.port,
    `/api/videos?character=chara1&file=${encodeURIComponent('chara1.jpg')}`,
  )).body.toString('utf8'));
  assert.equal(list.videos.length, 2);

  const catalog = JSON.parse((await request(ctx.port, '/api/catalog')).body.toString('utf8'));
  const chara1 = catalog.characters.find((c) => c.id === 'chara1');
  const dressD1 = catalog.clothes.find((d) => d.id === 'd1');
  assert.equal(chara1.videoCount, 7);
  assert.equal(dressD1.videoCount, 5);

  const older = list.videos[1];
  const saved = await request(ctx.port, '/api/video-selection', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      character: 'chara1',
      dress: '__character__',
      file: older.file,
      sourceFile: 'chara1.jpg',
    }),
  });
  assert.equal(saved.status, 200);

  const catalog2 = JSON.parse((await request(ctx.port, '/api/catalog')).body.toString('utf8'));
  assert.equal(
    catalog2.characters.find((c) => c.id === 'chara1')?.stageVideo?.__character__,
    older.file,
  );

  const cleared = await request(ctx.port, '/api/video-selection', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      character: 'chara1',
      dress: '__character__',
      file: null,
      sourceFile: 'chara1.jpg',
    }),
  });
  assert.equal(cleared.status, 200);
});

function dataUrl(buffer, mime = 'image/jpeg') {
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

test('登録済みと同じ画像は追加できず、カタログに登録日時が載る', async () => {
  const catalog = JSON.parse((await request(ctx.port, '/api/catalog')).body.toString('utf8'));
  const chara1 = catalog.characters.find((c) => c.id === 'chara1');
  assert.ok(chara1.registeredAt);
  assert.equal(Number.isNaN(Date.parse(chara1.registeredAt)), false);

  const duplicate = await request(ctx.port, '/api/upload', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'character', image: dataUrl(TINY_JPEG) }),
  });
  assert.equal(duplicate.status, 409);
  assert.match(duplicate.body.toString('utf8'), /chara1/);

  const unique = Buffer.concat([TINY_JPEG.subarray(0, TINY_JPEG.length - 2), Buffer.from([0x00, 0x3f, 0xff, 0xd9])]);
  const created = await request(ctx.port, '/api/upload', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'character', image: dataUrl(unique) }),
  });
  assert.equal(created.status, 201);

  const updated = JSON.parse((await request(ctx.port, '/api/catalog')).body.toString('utf8'));
  const added = updated.characters.find((c) => c.id === JSON.parse(created.body.toString('utf8')).id);
  assert.ok(added?.registeredAt);
});

test('after: stop server', async () => {
  await stopServer(ctx);
});
