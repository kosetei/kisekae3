import assert from 'node:assert/strict';
import test from 'node:test';
import { uniqueVideoStem } from '../lib/generator.js';

test('動画の基底名は生成ごとに一意で、元画像のステムを引き継ぐ', () => {
  const stem = 'd1__2026-12-01T00-00-00-000-abcd1234';
  const first = uniqueVideoStem(stem, new Date('2026-12-16T12:00:00.000Z'), '12345678-aaaa-bbbb-cccc-dddddddddddd');
  const second = uniqueVideoStem(stem, new Date('2026-12-16T12:00:00.000Z'), '87654321-aaaa-bbbb-cccc-dddddddddddd');
  assert.equal(first, `${stem}__2026-12-16T12-00-00-000Z-12345678`);
  assert.equal(second, `${stem}__2026-12-16T12-00-00-000Z-87654321`);
  assert.notEqual(first, second);

  const auto1 = uniqueVideoStem(stem);
  const auto2 = uniqueVideoStem(stem);
  assert.match(auto1, /^d1__2026-12-01T00-00-00-000-abcd1234__\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}$/);
  assert.notEqual(auto1, auto2);
});
