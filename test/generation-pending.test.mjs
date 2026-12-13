import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'public/generation-pending.js'), 'utf8');

// テストごとに新しいインスタンス（モジュールは内部 state を持つ）
function loadModule() {
  const context = { globalThis: {} };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(source, context);
  return context.GenerationPending;
}

const T0 = 1_700_000_000_000;

test('mark すると要求中になり、clear で消える', () => {
  const GP = loadModule();
  assert.equal(GP.isPending('chara1', 'd1', T0), false);
  GP.mark('chara1', 'd1', T0);
  assert.equal(GP.isPending('chara1', 'd1', T0), true);
  assert.equal(GP.size(T0), 1);
  GP.clear('chara1', 'd1');
  assert.equal(GP.isPending('chara1', 'd1', T0), false);
  assert.equal(GP.size(T0), 0);
});

test('同じキャラ×服を mark し直しても 1 件のまま', () => {
  const GP = loadModule();
  GP.mark('chara1', 'd1', T0);
  GP.mark('chara1', 'd1', T0 + 1000);
  assert.equal(GP.size(T0 + 1000), 1);
});

test('STALE_MS を超えた mark は捨てる', () => {
  const GP = loadModule();
  GP.mark('chara1', 'd1', T0);
  const later = T0 + GP.STALE_MS + 1;
  assert.equal(GP.isPending('chara1', 'd1', later), false);
  assert.equal(GP.size(later), 0);
  // ちょうど STALE_MS はまだ捨けない
  const GP2 = loadModule();
  GP2.mark('chara1', 'd1', T0);
  assert.equal(GP2.isPending('chara1', 'd1', T0 + GP2.STALE_MS), true);
});

test('サーバー側に queued / running のジョブがいたら引き継ぐ', () => {
  const GP = loadModule();
  GP.mark('chara1', 'd1', T0);
  GP.mark('chara1', 'd2', T0);
  const jobs = [
    { character: 'chara1', dress: 'd1', status: 'queued' },
    { character: 'chara1', dress: 'other', status: 'running' },
  ];
  assert.equal(GP.reconcile(jobs, T0), 1);
  assert.equal(GP.isPending('chara1', 'd1', T0), false);
  assert.equal(GP.isPending('chara1', 'd2', T0), true);

  GP.mark('chara1', 'd2', T0);
  assert.equal(GP.reconcile([{ character: 'chara1', dress: 'd2', status: 'running' }], T0), 1);
  assert.equal(GP.size(T0), 0);
});

test('completed / failed / cancelled は引き継がない', () => {
  const GP = loadModule();
  GP.mark('chara1', 'd1', T0);
  const jobs = [
    { character: 'chara1', dress: 'd1', status: 'completed' },
    { character: 'chara1', dress: 'd1', status: 'failed' },
    { character: 'chara1', dress: 'd1', status: 'cancelled' },
  ];
  assert.equal(GP.reconcile(jobs, T0), 0);
  assert.equal(GP.isPending('chara1', 'd1', T0), true);
});

test('別キャラの同 ID ジョブは引き継がない', () => {
  const GP = loadModule();
  GP.mark('chara1', 'd1', T0);
  assert.equal(GP.reconcile([{ character: 'chara2', dress: 'd1', status: 'queued' }], T0), 0);
  assert.equal(GP.isPending('chara1', 'd1', T0), true);
});

test('jobs が配列でなくても壊れない', () => {
  const GP = loadModule();
  GP.mark('chara1', 'd1', T0);
  assert.equal(GP.reconcile(undefined, T0), 0);
  assert.equal(GP.reconcile(null, T0), 0);
  assert.equal(GP.reconcile({}, T0), 0);
  assert.equal(GP.isPending('chara1', 'd1', T0), true);
});

test('reconcile と size でも期限切れを捨てる', () => {
  const GP = loadModule();
  GP.mark('chara1', 'd1', T0);
  GP.mark('chara1', 'd2', T0 + 10);
  const later = T0 + GP.STALE_MS + 100;
  assert.equal(GP.reconcile([], later), 0);
  assert.equal(GP.size(later), 0);
  assert.equal(GP.isPending('chara1', 'd1', later), false);
});

test('mark が無いときの reconcile / size / clear は無害', () => {
  const GP = loadModule();
  assert.equal(GP.reconcile([{ character: 'c', dress: 'd', status: 'queued' }], T0), 0);
  assert.equal(GP.size(T0), 0);
  GP.clear('nope', 'nope');
  assert.equal(GP.isPending('nope', 'nope', T0), false);
});
