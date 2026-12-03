import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  MIN_COMPRESS_BYTES,
  applyAssetVersions,
  assetKindFromMime,
  assetVersionFromStat,
  createGzipCache,
  etagMatches,
  fileEtag,
  fingerprintEtag,
  gzipBuffer,
  isCompressibleMime,
  isNotModified,
  negotiateEncoding,
  notModifiedSince,
  parseBytesRange,
  rangeIsFresh,
  requestAssetVersion,
  shouldCompress,
  staticCacheControl,
} from '../lib/http-send.js';

test('Accept-Encoding は gzip を選び、q=0 は拒否する', () => {
  assert.equal(negotiateEncoding('gzip'), 'gzip');
  assert.equal(negotiateEncoding('deflate, gzip;q=1.0, *;q=0.5'), 'gzip');
  assert.equal(negotiateEncoding('x-gzip'), 'gzip');
  assert.equal(negotiateEncoding('gzip;q=0'), null);
  assert.equal(negotiateEncoding('gzip;q=0, identity'), null);
  assert.equal(negotiateEncoding('deflate'), null);
  assert.equal(negotiateEncoding(''), null);
  assert.equal(negotiateEncoding(undefined), null);
  assert.equal(negotiateEncoding('*'), 'gzip');
  assert.equal(negotiateEncoding('*;q=0'), null);
  assert.equal(negotiateEncoding('GZIP'), 'gzip');
});

test('圧縮対象は HTML/JS/CSS/JSON で、画像と小さい本文と Range は除外する', () => {
  assert.equal(isCompressibleMime('text/html; charset=utf-8'), true);
  assert.equal(isCompressibleMime('text/css; charset=utf-8'), true);
  assert.equal(isCompressibleMime('text/javascript; charset=utf-8'), true);
  assert.equal(isCompressibleMime('application/json; charset=utf-8'), true);
  assert.equal(isCompressibleMime('image/svg+xml'), true);
  assert.equal(isCompressibleMime('image/webp'), false);
  assert.equal(isCompressibleMime('image/jpeg'), false);
  assert.equal(isCompressibleMime('image/png'), false);
  assert.equal(isCompressibleMime('image/gif'), false);
  assert.equal(isCompressibleMime('image/heic'), false);
  assert.equal(isCompressibleMime('application/octet-stream'), false);

  const compressible = {
    mime: 'application/json; charset=utf-8',
    length: MIN_COMPRESS_BYTES,
    acceptEncoding: 'gzip',
  };
  assert.equal(shouldCompress(compressible), true);
  assert.equal(shouldCompress({ ...compressible, length: MIN_COMPRESS_BYTES - 1 }), false);
  assert.equal(shouldCompress({ ...compressible, mime: 'image/webp' }), false);
  assert.equal(shouldCompress({ ...compressible, range: 'bytes=0-10' }), false);
  assert.equal(shouldCompress({ ...compressible, acceptEncoding: 'deflate' }), false);
});

test('gzip バッファは元に戻せる', () => {
  const src = Buffer.from('{"hello":"world"}'.repeat(40), 'utf8');
  const gz = gzipBuffer(src);
  assert.ok(gz.length < src.length);
  assert.equal(zlib.gunzipSync(gz).toString('utf8'), src.toString('utf8'));
});

test('gzip キャッシュは mtime とサイズでキーを分け、古い順に捨てる', () => {
  const cache = createGzipCache(2);
  const a = cache.key('/app.js', 100, 10);
  const b = cache.key('/app.js', 200, 10);
  const c = cache.key('/style.css', 100, 20);
  cache.set(a, Buffer.from('a'));
  cache.set(b, Buffer.from('b'));
  assert.equal(cache.size, 2);
  assert.equal(cache.get(a).toString(), 'a'); // a を最近使いに
  cache.set(c, Buffer.from('c'));
  assert.equal(cache.size, 2);
  assert.equal(cache.get(a).toString(), 'a');
  assert.equal(cache.get(c).toString(), 'c');
  assert.equal(cache.get(b), null);
  assert.notEqual(cache.key('/app.js', 100, 10), cache.key('/app.js', 101, 10));
});

test('ETag はファイルの mtime とサイズ、カタログは fingerprint のハッシュから作る', () => {
  const stat = { mtimeMs: 0x11f0, size: 255 };
  assert.equal(fileEtag(stat), '"11f0-ff"');
  assert.equal(fileEtag(stat, 'gzip'), '"11f0-ff-gzip"');
  const a = fingerprintEtag('dir=/tmp/store');
  const b = fingerprintEtag('dir=/tmp/store', 'gzip');
  const c = fingerprintEtag('dir=/tmp/store-changed');
  assert.match(a, /^"[0-9a-f]{40}"$/);
  assert.equal(b, a.slice(0, -1) + '-gzip"');
  assert.notEqual(a, c);
});

test('If-None-Match と If-Modified-Since で 304 判定する', () => {
  const etag = '"11f0-ff-gzip"';
  assert.equal(etagMatches(etag, etag), true);
  assert.equal(etagMatches(`W/${etag}, "other"`, etag), true);
  assert.equal(etagMatches('"nope"', etag), false);
  assert.equal(etagMatches('*', etag), true);
  assert.equal(etagMatches('', etag), false);

  const mtime = new Date('2026-12-03T00:00:00.500Z');
  assert.equal(notModifiedSince('Thu, 03 Dec 2026 00:00:00 GMT', mtime), true);
  assert.equal(notModifiedSince('Wed, 02 Dec 2026 23:59:59 GMT', mtime), false);

  assert.equal(isNotModified({ 'if-none-match': etag }, { etag, mtime }), true);
  // If-None-Match が優先。日付が古くても ETag が違えば 304 にしない
  assert.equal(isNotModified({
    'if-none-match': '"other"',
    'if-modified-since': 'Thu, 03 Dec 2026 00:00:00 GMT',
  }, { etag, mtime }), false);
  assert.equal(isNotModified({
    'if-modified-since': 'Thu, 03 Dec 2026 00:00:00 GMT',
  }, { etag, mtime }), true);
});

test('キャッシュ方針: HTML は no-cache、バージョン一致の JS/CSS/画像だけ長期キャッシュ', () => {
  assert.equal(staticCacheControl({ kind: 'html' }), 'no-cache');
  assert.equal(staticCacheControl({ kind: 'js', versioned: true }), 'public, max-age=31536000, immutable');
  assert.equal(staticCacheControl({ kind: 'css', versioned: true }), 'public, max-age=31536000, immutable');
  assert.equal(staticCacheControl({ kind: 'image', versioned: true }), 'private, max-age=31536000, immutable');
  assert.equal(staticCacheControl({ kind: 'js', versioned: false }), 'no-cache');
  assert.equal(staticCacheControl({ kind: 'css' }), 'no-cache');
  assert.equal(staticCacheControl({ kind: 'image', versioned: false }), null);
  assert.equal(staticCacheControl({ kind: 'image' }), null);
  assert.equal(assetKindFromMime('text/javascript; charset=utf-8'), 'js');
  assert.equal(assetKindFromMime('text/css; charset=utf-8'), 'css');
  assert.equal(assetKindFromMime('text/html; charset=utf-8'), 'html');
});

test('index.html のアセットに ?v= を付け、バージョンは mtime とサイズから決める', () => {
  const html = `<link rel="stylesheet" href="/style.css" />
<script src="/app.js" defer></script>
<script src="https://example.com/x.js"></script>`;
  const out = applyAssetVersions(html, { '/style.css': 'aa-bb', '/app.js': 'cc-dd' });
  assert.match(out, /href="\/style\.css\?v=aa-bb"/);
  assert.match(out, /src="\/app\.js\?v=cc-dd"/);
  assert.match(out, /src="https:\/\/example.com\/x.js"/);
  assert.equal(applyAssetVersions(html, {}), html);
  assert.equal(
    assetVersionFromStat({ mtimeMs: 0x11f0, size: 255 }),
    '11f0-ff',
  );
  assert.equal(requestAssetVersion('/app.js?v=11f0-ff'), '11f0-ff');
  assert.equal(requestAssetVersion('/app.js'), null);
});

test('bytes Range は単一範囲だけ解釈する', () => {
  assert.deepEqual(parseBytesRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(parseBytesRange('bytes=10-', 100), { start: 10, end: 99 });
  assert.deepEqual(parseBytesRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseBytesRange('bytes=0-999', 100), { start: 0, end: 99 });
  assert.equal(parseBytesRange(undefined, 100), null);
  assert.equal(parseBytesRange('', 100), null);
  assert.deepEqual(parseBytesRange('bytes=100-200', 100), { unsatisfiable: true });
  assert.deepEqual(parseBytesRange('bytes=0-10,20-30', 100), { unsatisfiable: true });
  assert.equal(rangeIsFresh(undefined, { etag: '"abc"' }), true);
  assert.equal(rangeIsFresh('"abc"', { etag: '"abc"' }), true);
  assert.equal(rangeIsFresh('"other"', { etag: '"abc"' }), false);
});
