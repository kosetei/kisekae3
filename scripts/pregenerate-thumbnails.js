import path from 'node:path';
import { fileURLToPath } from 'node:url';
import '../lib/load-env.js'; // .env を読む (Node 18 互換)
import { createThumbnailer, thumbnailConfig } from '../lib/thumbnails.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const storeDir = path.join(root, 'store');
const thumbs = createThumbnailer({ storeDir, ...thumbnailConfig() });

const result = await thumbs.pregenerate();
console.log(`画像 (${result.files} 枚 x 一覧用/画面用): 成功 ${result.ok} / 元画像のまま ${result.fallback} / 対象外 ${result.skipped}（全 ${result.total} 件）`);
if (result.ok === 0 && result.total > 0 && result.fallback === result.total) {
  process.exitCode = 1;
}
