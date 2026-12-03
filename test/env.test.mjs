import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadDotEnvFile } from '../lib/env.js';

function makeEnvFile(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kisekae3-env-'));
  fs.writeFileSync(path.join(dir, '.env'), contents);
  return dir;
}

test('無いキーだけ env に設定する。既存の値は上書きしない', () => {
  const dir = makeEnvFile([
    'COMFYUI_URL=http://192.168.10.135:8188',
    '',
    '# comment line',
    'WOL_MAC=98-EE-CB-CB-63-63',
    'export QUOTED="quoted value"',
    'BAD LINE WITHOUT EQUALS',
  ].join('\n'));
  const env = { WOL_MAC: 'already-set' };
  const applied = loadDotEnvFile('.env', env, dir);
  assert.equal(env.COMFYUI_URL, 'http://192.168.10.135:8188');
  assert.equal(env.WOL_MAC, 'already-set');
  assert.equal(env.QUOTED, 'quoted value');
  assert.equal(env['BAD LINE WITHOUT EQUALS'], undefined);
  assert.equal(applied, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('CRLF・空値・値の中の = に対応する', () => {
  const dir = makeEnvFile('A=1\r\nB=\r\nC=x=y\r\n');
  const env = {};
  loadDotEnvFile('.env', env, dir);
  assert.equal(env.A, '1');
  assert.equal(env.B, '');
  assert.equal(env.C, 'x=y');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('.env が無ければ 0 を返して何もしない (systemd の EnvironmentFile 運用)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kisekae3-env-'));
  const env = { PORT: '3000' };
  assert.equal(loadDotEnvFile('.env', env, dir), 0);
  assert.equal(env.PORT, '3000');
  fs.rmSync(dir, { recursive: true, force: true });
});
