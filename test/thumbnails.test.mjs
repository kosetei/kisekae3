import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cacheRelPath, createThumbnailer, parseThumbPath, resolveSource } from '../lib/thumbnails.js';

function makeStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kisekae3-thumbs-'));
  fs.mkdirSync(path.join(root, 'characters'), { recursive: true });
  fs.mkdirSync(path.join(root, 'clothes'), { recursive: true });
  fs.mkdirSync(path.join(root, 'generated', 'chara1'), { recursive: true });
  return root;
}

function writeFile(file, contents = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

test('キャッシュパスはソースの相対パスに .webp を足す', () => {
  assert.equal(cacheRelPath('characters/chara1.png'), 'characters/chara1.png.webp');
  assert.equal(cacheRelPath('generated/chara1/d1__v2.jpg'), 'generated/chara1/d1__v2.jpg.webp');
  assert.equal(cacheRelPath(path.join('clothes', 'd1.webp')), 'clothes/d1.webp.webp');
});

test('パストラバーサルや許可外の場所は拒否する', () => {
  const store = makeStore();
  writeFile(path.join(store, 'characters', 'chara1.png'));
  writeFile(path.join(store, 'prompt-settings.json'), '{}');
  writeFile(path.join(store, 'thumbs', 'characters', 'chara1.png.webp'), 'old');

  const forbidden = [
    '../package.json',
    '../../etc/passwd',
    'characters/../../prompt-settings.json',
    'characters/../../../package.json',
    '/characters/../prompt-settings.json',
    'thumbs/characters/chara1.png.webp',
    'prompt-settings.json',
    'characters/foo.txt',
    '',
    '..',
    'characters/./../clothes/secret.png',
  ];
  for (const urlPath of forbidden) {
    const parsed = parseThumbPath(urlPath);
    const resolved = resolveSource(store, urlPath);
    assert.equal(resolved.error, 'forbidden', urlPath);
    if (urlPath && !urlPath.endsWith('.txt') && urlPath.includes('.')) {
      // parse も拒否するか、resolve が拒否すれば十分
      assert.ok(parsed.error === 'forbidden' || resolved.error === 'forbidden', urlPath);
    }
  }

  const ok = resolveSource(store, 'characters/chara1.png');
  assert.equal(ok.error, undefined);
  assert.equal(path.basename(ok.source), 'chara1.png');
  assert.ok(ok.cache.endsWith(path.join('thumbs', 'characters', 'chara1.png.webp')));

  assert.equal(resolveSource(store, 'characters/missing.png').error, 'not_found');
  fs.rmSync(store, { recursive: true, force: true });
});

test('ffmpeg が無いときは元画像を返し、失敗は一度だけ記録する', async () => {
  const store = makeStore();
  const source = path.join(store, 'clothes', 'd1.jpg');
  writeFile(source, 'not-a-real-jpeg');
  const warnings = [];
  const thumbs = createThumbnailer({
    storeDir: store,
    ffmpegPath: path.join(store, 'no-such-ffmpeg'),
    log: { warn: (message) => warnings.push(message) },
  });

  const first = await thumbs.serve('clothes/d1.jpg');
  assert.equal(first.fallback, true);
  assert.equal(first.file, fs.realpathSync(source));
  assert.equal(first.mime, 'image/jpeg');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /ffmpeg/);

  const second = await thumbs.serve('clothes/d1.jpg');
  assert.equal(second.fallback, true);
  assert.equal(warnings.length, 1);

  fs.rmSync(store, { recursive: true, force: true });
});

const ffmpegCheck = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
const hasFfmpeg = ffmpegCheck.status === 0;

test('ffmpeg があれば長辺 400px の WebP を作り、再リクエストではキャッシュを使う', { skip: !hasFfmpeg }, async () => {
  const store = makeStore();
  const source = path.join(store, 'generated', 'chara1', 'd1.png');
  const makeSource = spawnSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=red:s=800x600',
    '-frames:v', '1',
    source,
  ], { encoding: 'utf8' });
  assert.equal(makeSource.status, 0, makeSource.stderr);

  const thumbs = createThumbnailer({ storeDir: store, ffmpegPath: 'ffmpeg', concurrency: 2 });
  const first = await thumbs.serve('generated/chara1/d1.png');
  assert.equal(first.fallback, false);
  assert.equal(first.mime, 'image/webp');
  assert.equal(fs.existsSync(first.file), true);
  const firstStat = fs.statSync(first.file);
  assert.ok(firstStat.size > 0);
  assert.ok(firstStat.size < fs.statSync(source).size);

  const probe = spawnSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,codec_name',
    '-of', 'csv=p=0',
    first.file,
  ], { encoding: 'utf8' });
  if (probe.status === 0) {
    const [codec, width, height] = probe.stdout.trim().split(',');
    assert.equal(codec, 'webp');
    assert.equal(Number(width), 400);
    assert.equal(Number(height), 300);
  }

  const firstMtime = firstStat.mtimeMs;
  const second = await thumbs.serve('generated/chara1/d1.png');
  assert.equal(second.file, first.file);
  assert.equal(fs.statSync(second.file).mtimeMs, firstMtime);

  // ソースの方が新しければ作り直す
  const later = Date.now() + 2000;
  fs.utimesSync(source, later / 1000, later / 1000);
  const refreshed = await thumbs.serve('generated/chara1/d1.png');
  assert.equal(refreshed.fallback, false);
  assert.ok(fs.statSync(refreshed.file).mtimeMs >= fs.statSync(source).mtimeMs);

  // 小さい画像は拡大しない
  const small = path.join(store, 'characters', 'icon.png');
  const makeSmall = spawnSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=blue:s=120x80',
    '-frames:v', '1',
    small,
  ], { encoding: 'utf8' });
  assert.equal(makeSmall.status, 0, makeSmall.stderr);
  const smallThumb = await thumbs.serve('characters/icon.png');
  assert.equal(smallThumb.fallback, false);
  const smallProbe = spawnSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height',
    '-of', 'csv=p=0',
    smallThumb.file,
  ], { encoding: 'utf8' });
  if (smallProbe.status === 0) {
    const [width, height] = smallProbe.stdout.trim().split(',').map(Number);
    assert.equal(width, 120);
    assert.equal(height, 80);
  }

  fs.rmSync(store, { recursive: true, force: true });
});
