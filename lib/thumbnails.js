import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const ALLOWED_ROOTS = new Set(['characters', 'clothes', 'generated']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.heic', '.heif']);
const PASS_THROUGH_EXTS = new Set(['.svg']);
const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.svg': 'image/svg+xml',
};

export const DEFAULT_MAX_EDGE = 400;
export const DEFAULT_QUALITY = 80;
export const DEFAULT_TIMEOUT_MS = 30000;
export const DEFAULT_CONCURRENCY = 2;

export function thumbnailConfig(env = process.env) {
  return {
    ffmpegPath: env.FFMPEG_PATH || 'ffmpeg',
    maxEdge: positiveInt(env.THUMB_MAX_EDGE, DEFAULT_MAX_EDGE),
    quality: clampInt(env.THUMB_QUALITY, DEFAULT_QUALITY, 0, 100),
    timeoutMs: positiveInt(env.THUMB_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    concurrency: positiveInt(env.THUMB_CONCURRENCY, DEFAULT_CONCURRENCY),
  };
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function isInside(root, target) {
  const base = path.resolve(root);
  const resolved = path.resolve(target);
  return resolved === base || resolved.startsWith(base + path.sep);
}

export function cacheRelPath(relSource) {
  return `${String(relSource).split(/[/\\]+/).filter(Boolean).join('/')}.webp`;
}

export function parseThumbPath(urlPath) {
  const trimmed = String(urlPath ?? '').replace(/^\/+/, '');
  if (!trimmed || trimmed.includes('\0')) return { error: 'forbidden' };
  const parts = trimmed.split(/[/\\]+/).filter(Boolean);
  if (!parts.length) return { error: 'forbidden' };
  if (parts.some((part) => part === '.' || part === '..' || part.includes('\0'))) {
    return { error: 'forbidden' };
  }
  if (parts[0].includes(':') || path.isAbsolute(parts[0])) return { error: 'forbidden' };
  if (!ALLOWED_ROOTS.has(parts[0])) return { error: 'forbidden' };
  const ext = path.extname(parts[parts.length - 1]).toLowerCase();
  if (!IMAGE_EXTS.has(ext) && !PASS_THROUGH_EXTS.has(ext)) return { error: 'forbidden' };
  return { parts, rel: parts.join('/'), ext };
}

export function resolveSource(storeDir, urlPath) {
  const parsed = parseThumbPath(urlPath);
  if (parsed.error) return parsed;
  const storeRoot = path.resolve(storeDir);
  const allowedRoot = path.resolve(storeRoot, parsed.parts[0]);
  const source = path.resolve(storeRoot, ...parsed.parts);
  if (!isInside(storeRoot, source) || !isInside(allowedRoot, source)) {
    return { error: 'forbidden' };
  }
  if (!fs.existsSync(source)) return { error: 'not_found' };
  let real;
  try {
    real = fs.realpathSync(source);
  } catch {
    return { error: 'not_found' };
  }
  if (!isInside(storeRoot, real) || !isInside(allowedRoot, real)) return { error: 'forbidden' };
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    return { error: 'not_found' };
  }
  if (!stat.isFile()) return { error: 'not_found' };
  const cache = path.resolve(storeRoot, 'thumbs', ...parsed.parts) + '.webp';
  const thumbsRoot = path.resolve(storeRoot, 'thumbs');
  if (!isInside(thumbsRoot, cache)) return { error: 'forbidden' };
  return {
    rel: parsed.rel,
    ext: parsed.ext,
    source: real,
    cache,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    mime: MIME[parsed.ext] ?? 'application/octet-stream',
  };
}

function cacheIsFresh(cachePath, sourceMtimeMs) {
  try {
    const stat = fs.statSync(cachePath);
    return stat.isFile() && stat.size > 0 && stat.mtimeMs >= sourceMtimeMs;
  } catch {
    return false;
  }
}

function scaleFilter(maxEdge) {
  const edge = Number.isInteger(maxEdge) && maxEdge > 0 ? maxEdge : DEFAULT_MAX_EDGE;
  return `scale='min(iw,${edge})':'min(ih,${edge})':force_original_aspect_ratio=decrease`;
}

function runFfmpeg(ffmpegPath, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 8000) stderr = stderr.slice(-4000);
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error(`ffmpeg timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      if (code === 0) finish();
      else finish(new Error(`ffmpeg exited ${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
    });
  });
}

export function createThumbnailer(options = {}) {
  const storeDir = options.storeDir;
  if (!storeDir) throw new Error('storeDir is required');
  const ffmpegPath = options.ffmpegPath || 'ffmpeg';
  const maxEdge = options.maxEdge || DEFAULT_MAX_EDGE;
  const quality = options.quality == null ? DEFAULT_QUALITY : options.quality;
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const concurrency = Math.max(1, options.concurrency || DEFAULT_CONCURRENCY);
  const log = options.log || console;

  const inflight = new Map();
  const queue = [];
  let active = 0;
  let loggedMissing = false;
  let loggedFailure = false;

  function warnOnce(kind, message) {
    if (kind === 'missing') {
      if (loggedMissing) return;
      loggedMissing = true;
    } else {
      if (loggedFailure) return;
      loggedFailure = true;
    }
    if (typeof log.warn === 'function') log.warn(message);
    else if (typeof log === 'function') log(message);
  }

  function withSource(resolved, result) {
    return {
      ...result,
      source: resolved.source,
      sourceMtimeMs: resolved.mtimeMs,
      sourceSize: resolved.size,
    };
  }

  function originalResult(resolved) {
    return withSource(resolved, { file: resolved.source, mime: resolved.mime, fallback: true });
  }

  function thumbResult(resolved) {
    return withSource(resolved, { file: resolved.cache, mime: 'image/webp', fallback: false });
  }

  async function convert(resolved) {
    fs.mkdirSync(path.dirname(resolved.cache), { recursive: true });
    const tmp = `${resolved.cache}.${randomUUID()}.tmp.webp`;
    const args = [
      '-y',
      '-hide_banner',
      '-loglevel', 'error',
      '-i', resolved.source,
      '-vf', scaleFilter(maxEdge),
      '-frames:v', '1',
      '-c:v', 'libwebp',
      '-quality', String(quality),
      '-f', 'webp',
      tmp,
    ];
    try {
      await runFfmpeg(ffmpegPath, args, timeoutMs);
      const stat = fs.statSync(tmp);
      if (!stat.isFile() || stat.size <= 0) throw new Error('ffmpeg produced an empty file');
      fs.renameSync(tmp, resolved.cache);
      const mtime = Math.max(Date.now(), resolved.mtimeMs) / 1000;
      fs.utimesSync(resolved.cache, mtime, mtime);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw error;
    }
  }

  function runQueued() {
    while (active < concurrency && queue.length) {
      const job = queue.shift();
      active += 1;
      Promise.resolve()
        .then(job.work)
        .then(job.resolve, job.reject)
        .finally(() => {
          active -= 1;
          runQueued();
        });
    }
  }

  function enqueue(work) {
    return new Promise((resolve, reject) => {
      queue.push({ work, resolve, reject });
      runQueued();
    });
  }

  async function build(resolved) {
    if (PASS_THROUGH_EXTS.has(resolved.ext)) return originalResult(resolved);
    if (cacheIsFresh(resolved.cache, resolved.mtimeMs)) return thumbResult(resolved);
    try {
      await enqueue(() => convert(resolved));
      // 書き込み直後はサムネの mtime がソースより古いことがある（テストの先回り時刻など）ので、存在だけ見る
      try {
        const written = fs.statSync(resolved.cache);
        if (written.isFile() && written.size > 0) return thumbResult(resolved);
      } catch { /* fall through */ }
      throw new Error('thumbnail was not written');
    } catch (error) {
      if (error && (error.code === 'ENOENT' || /spawn .* ENOENT/.test(String(error)))) {
        warnOnce('missing', `サムネイルを作れません（ffmpeg が見つからないため、元画像を返します）。FFMPEG_PATH=${ffmpegPath}`);
      } else {
        warnOnce('failure', `サムネイルを作れませんでした（元画像を返します）: ${error.message}`);
      }
      return originalResult(resolved);
    }
  }

  function ensureResolved(resolved) {
    const key = resolved.source;
    if (inflight.has(key)) return inflight.get(key);
    const pending = build(resolved).finally(() => {
      if (inflight.get(key) === pending) inflight.delete(key);
    });
    inflight.set(key, pending);
    return pending;
  }

  return {
    resolve(urlPath) {
      return resolveSource(storeDir, urlPath);
    },
    async serve(urlPath) {
      const resolved = resolveSource(storeDir, urlPath);
      if (resolved.error) return resolved;
      return ensureResolved(resolved);
    },
    async ensureFile(sourcePath) {
      const rel = path.relative(path.resolve(storeDir), path.resolve(sourcePath));
      const resolved = resolveSource(storeDir, rel);
      if (resolved.error) return resolved;
      return ensureResolved(resolved);
    },
    prefetch(sourcePath) {
      this.ensureFile(sourcePath).catch(() => {});
    },
    removeFor(sourcePath) {
      const rel = path.relative(path.resolve(storeDir), path.resolve(sourcePath));
      const parsed = parseThumbPath(rel);
      if (parsed.error) return;
      const cache = path.resolve(storeDir, 'thumbs', ...parsed.parts) + '.webp';
      const thumbsRoot = path.resolve(storeDir, 'thumbs');
      if (!isInside(thumbsRoot, cache)) return;
      try { fs.unlinkSync(cache); } catch { /* ignore */ }
    },
    async pregenerate() {
      const roots = ['characters', 'clothes', 'generated'];
      const files = [];
      const walk = (dir) => {
        let entries;
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.isFile()) files.push(full);
        }
      };
      for (const root of roots) walk(path.join(storeDir, root));
      let ok = 0;
      let fallback = 0;
      let skipped = 0;
      for (const file of files) {
        const result = await this.ensureFile(file);
        if (result.error) skipped += 1;
        else if (result.fallback) fallback += 1;
        else ok += 1;
      }
      return { total: files.length, ok, fallback, skipped };
    },
  };
}
