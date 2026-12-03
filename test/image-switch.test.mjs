import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'public/image-switch.js'), 'utf8');
const context = { globalThis: {}, URL };
context.globalThis = context;
vm.createContext(context);
vm.runInContext(source, context);
const { imageUrlKey, sameResourceUrl, whenImageReady } = context.ImageSwitch;

function fakeImage({ complete, naturalWidth } = {}) {
  const image = new EventEmitter();
  image.complete = complete === true;
  image.naturalWidth = naturalWidth || 0;
  image.addEventListener = (event, handler) => image.on(event, handler);
  return image;
}

test('同じ画像は ?v= や絶対 URL が違っても同一とみなす', () => {
  assert.equal(imageUrlKey('/store/generated/chara1/d1.png?v=11f0-ff'), '/store/generated/chara1/d1.png');
  assert.equal(
    imageUrlKey('http://192.168.0.8:8080/thumb/generated/chara1/d1.png?v=abc'),
    '/thumb/generated/chara1/d1.png',
  );
  assert.equal(sameResourceUrl('/store/a.png?v=1', '/store/a.png?v=2'), true);
  assert.equal(sameResourceUrl('/store/a.png', '/store/a.png?v=11f0-ff'), true);
  assert.equal(
    sameResourceUrl('/thumb/a.png?v=1', 'http://example.test/thumb/a.png?v=2'),
    true,
  );
  assert.equal(sameResourceUrl('/store/a.png?v=1', '/store/b.png?v=1'), false);
  assert.equal(sameResourceUrl('/store/a.png?v=1', '/thumb/a.png?v=1'), false);
  assert.equal(sameResourceUrl('', '/store/a.png'), false);
  assert.equal(sameResourceUrl(null, '/store/a.png'), false);
});

test('キャッシュ済み（complete）なら load が来なくても進む。二重には呼ばない', () => {
  const cached = fakeImage({ complete: true, naturalWidth: 120 });
  let loads = 0;
  let errors = 0;
  whenImageReady(cached, () => { loads += 1; }, () => { errors += 1; });
  assert.equal(loads, 1);
  assert.equal(errors, 0);
  cached.emit('load');
  assert.equal(loads, 1);

  const pending = fakeImage({ complete: false, naturalWidth: 0 });
  whenImageReady(pending, () => { loads += 1; }, () => { errors += 1; });
  assert.equal(loads, 1);
  pending.emit('load');
  assert.equal(loads, 2);
  assert.equal(errors, 0);
});

test('未キャッシュでエラーになったら onError を一度だけ呼ぶ', () => {
  const broken = fakeImage({ complete: false, naturalWidth: 0 });
  let loads = 0;
  let errors = 0;
  whenImageReady(broken, () => { loads += 1; }, () => { errors += 1; });
  assert.equal(loads, 0);
  assert.equal(errors, 0);
  broken.emit('error');
  broken.emit('error');
  assert.equal(loads, 0);
  assert.equal(errors, 1);
});
