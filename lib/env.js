import fs from 'node:fs';
import path from 'node:path';

// Node 18 互換: --env-file-if-exists の代わりに .env を読む最小ローダー。
// 環境に無いキーだけ設定する (systemd の EnvironmentFile や shell の export を壊さない)
export function loadDotEnvFile(file = '.env', env = process.env, cwd = process.cwd()) {
  const target = path.isAbsolute(file) ? file : path.join(cwd, file);
  let text;
  try {
    text = fs.readFileSync(target, 'utf8');
  } catch {
    return 0;
  }
  let applied = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).replace(/^export\s+/, '').trim();
    if (!key || env[key] !== undefined) continue;
    env[key] = unquote(line.slice(eq + 1).trim());
    applied += 1;
  }
  return applied;
}

function unquote(value) {
  const quoted = value.match(/^(['"])([\s\S]*)\1$/);
  return quoted ? quoted[2] : value;
}
