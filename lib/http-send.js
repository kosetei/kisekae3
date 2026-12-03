import crypto from 'node:crypto';
import zlib from 'node:zlib';

export const MIN_COMPRESS_BYTES = 256;
const GZIP_CACHE_LIMIT = 32;

// ---------------------------------------------------------------------------
// Accept-Encoding / gzip
// ---------------------------------------------------------------------------

function quality(params, fallback = 1) {
  for (const param of params) {
    const trimmed = param.trim();
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    if (trimmed.slice(0, eq).trim() !== 'q') continue;
    const value = Number(trimmed.slice(eq + 1).trim());
    return Number.isFinite(value) ? value : fallback;
  }
  return fallback;
}

// gzip だけ扱う（br は入れない）。q=0 は拒否。gzip が無く * が正なら gzip にする。
export function negotiateEncoding(acceptEncoding) {
  if (typeof acceptEncoding !== 'string' || !acceptEncoding.trim()) return null;
  let gzipQ = null;
  let starQ = null;
  for (const part of acceptEncoding.split(',')) {
    const bits = part.trim().split(';');
    const name = (bits[0] || '').trim().toLowerCase();
    const q = quality(bits.slice(1));
    if (name === 'gzip' || name === 'x-gzip') gzipQ = q;
    else if (name === '*') starQ = q;
  }
  if (gzipQ != null) return gzipQ > 0 ? 'gzip' : null;
  if (starQ != null && starQ > 0) return 'gzip';
  return null;
}

export function isCompressibleMime(mime) {
  if (typeof mime !== 'string' || !mime) return false;
  const type = mime.split(';')[0].trim().toLowerCase();
  return type.startsWith('text/')
    || type === 'application/json'
    || type === 'application/javascript'
    || type === 'image/svg+xml';
}

export function shouldCompress({ mime, length, acceptEncoding, range } = {}) {
  if (range) return false;
  if (!isCompressibleMime(mime)) return false;
  if (Number.isFinite(length) && length < MIN_COMPRESS_BYTES) return false;
  return negotiateEncoding(acceptEncoding) === 'gzip';
}

export function gzipBuffer(buffer) {
  return zlib.gzipSync(buffer, { level: 6 });
}

export function createGzipCache(limit = GZIP_CACHE_LIMIT) {
  const entries = new Map();
  return {
    key(filePath, mtimeMs, size) {
      return `${filePath}:${Math.trunc(mtimeMs)}:${size}`;
    },
    get(key) {
      const hit = entries.get(key);
      if (!hit) return null;
      // 最近使ったものを末尾へ
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    },
    set(key, value) {
      if (entries.has(key)) entries.delete(key);
      entries.set(key, value);
      while (entries.size > limit) {
        const oldest = entries.keys().next().value;
        entries.delete(oldest);
      }
      return value;
    },
    get size() {
      return entries.size;
    },
  };
}

// ---------------------------------------------------------------------------
// ETag / 304
// ---------------------------------------------------------------------------

export function fileEtag(stat, encoding = null) {
  const base = `${Math.trunc(stat.mtimeMs).toString(16)}-${Number(stat.size).toString(16)}`;
  return encoding ? `"${base}-${encoding}"` : `"${base}"`;
}

export function fingerprintEtag(fingerprint, encoding = null) {
  const hash = crypto.createHash('sha1').update(String(fingerprint)).digest('hex');
  return encoding ? `"${hash}-${encoding}"` : `"${hash}"`;
}

export function etagMatches(ifNoneMatch, etag) {
  if (typeof ifNoneMatch !== 'string' || !ifNoneMatch.trim() || !etag) return false;
  const header = ifNoneMatch.trim();
  if (header === '*') return true;
  const wanted = unwrapEtag(etag);
  return header.split(',').some((part) => unwrapEtag(part) === wanted);
}

function unwrapEtag(value) {
  return String(value).trim().replace(/^W\//, '').trim();
}

export function notModifiedSince(ifModifiedSince, mtime) {
  if (typeof ifModifiedSince !== 'string' || !ifModifiedSince) return false;
  const since = Date.parse(ifModifiedSince);
  const time = mtime instanceof Date ? mtime.getTime() : Number(mtime);
  if (!Number.isFinite(since) || !Number.isFinite(time)) return false;
  return Math.floor(time / 1000) <= Math.floor(since / 1000);
}

export function isNotModified(headers, { etag, mtime } = {}) {
  const inm = headers?.['if-none-match'];
  if (inm) return etagMatches(inm, etag);
  if (headers?.['if-modified-since'] && mtime) {
    return notModifiedSince(headers['if-modified-since'], mtime);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Cache-Control
// ---------------------------------------------------------------------------

// index.html は毎回再検証。JS/CSS/画像は ?v= が今のファイルと一致するときだけ長期キャッシュ。
// JS/CSS で一致しないときは no-cache で再検証。画像で一致しない（または ?v= が無い）ときは
// Cache-Control を付けず、保存期間はブラウザーに任せる。
export function staticCacheControl({ kind, versioned = false } = {}) {
  if (kind === 'html') return 'no-cache';
  if (kind === 'image' && versioned) {
    return 'private, max-age=31536000, immutable';
  }
  if ((kind === 'js' || kind === 'css') && versioned) {
    return 'public, max-age=31536000, immutable';
  }
  if (kind === 'js' || kind === 'css') return 'no-cache';
  return null;
}

export function assetKindFromMime(mime) {
  const type = String(mime || '').split(';')[0].trim().toLowerCase();
  if (type === 'text/html') return 'html';
  if (type === 'text/css') return 'css';
  if (type === 'text/javascript' || type === 'application/javascript') return 'js';
  return 'other';
}

export function requestAssetVersion(url) {
  try {
    const parsed = typeof url === 'string' ? new URL(url, 'http://localhost') : url;
    const value = parsed.searchParams.get('v');
    return value || null;
  } catch {
    return null;
  }
}

export function assetVersionFromStat(stat) {
  return `${Math.trunc(stat.mtimeMs).toString(16)}-${Number(stat.size).toString(16)}`;
}

// index.html の /style.css や /app.js に ?v= を付ける。既にクエリがあるものは触らない。
export function applyAssetVersions(html, versions) {
  if (typeof html !== 'string') return html;
  return html.replace(/(href|src)="(\/[^"?#]+\.(?:css|js))"/g, (match, attr, assetPath) => {
    const version = versions && versions[assetPath];
    if (!version) return match;
    return `${attr}="${assetPath}?v=${encodeURIComponent(version)}"`;
  });
}

// Range: 単一の bytes= だけ扱う。複数範囲は未対応として無視（全文を返す側で判断する）。
export function parseBytesRange(header, size) {
  if (typeof header !== 'string' || !header.trim()) return null;
  if (!Number.isFinite(size) || size < 0) return null;
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) return { unsatisfiable: true };
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(',')) return { unsatisfiable: true };
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (match[1] === '' && match[2] === '')) return { unsatisfiable: true };
  if (size === 0) return { unsatisfiable: true };
  let start;
  let end;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (!Number.isInteger(suffix) || suffix <= 0) return { unsatisfiable: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Number(match[2]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
      return { unsatisfiable: true };
    }
    if (end >= size) end = size - 1;
  }
  if (start >= size) return { unsatisfiable: true };
  return { start, end };
}

// If-Range が無い、または現在の ETag / 日付と一致するときだけ部分応答してよい。
export function rangeIsFresh(ifRange, { etag, mtime } = {}) {
  if (typeof ifRange !== 'string' || !ifRange.trim()) return true;
  const value = ifRange.trim();
  if (value.startsWith('"') || value.startsWith("W/")) return etagMatches(value, etag);
  return notModifiedSince(value, mtime);
}
