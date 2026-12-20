import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import './lib/load-env.js'; // .env を読む (他の lib が env を読む前に実行する)
import { estimateSleep, noteGenerationFinished } from './lib/sleep-estimate.js';
import { checkComfyuiHttp, checkServerStatus, comfyuiTarget, freeComfyMemoryIfIdle, collectImage, isMockGenerator, sendWakeOnLan, submitImage, getDefaultPrompt, getDefaultSeed, submitVideoJob, collectVideoJob, getDefaultVideoPrompt, getDefaultVideoPromptParts, getDefaultVideoSeconds, assembleVideoPrompt, splitVideoPrompt, applyVideoPromptAlignment } from './lib/generator.js';
import { createGenerationJobQueue } from './lib/generation-job-queue.js';
import { ensureAndWait, ensureStatus, isEnsureInProgress, launcherConfig, startEnsure } from './lib/comfyui-launcher.js';
import { extendPcSleep, readPcSleep } from './lib/pc-power.js';
import { createLeaseSession, GpuBusyError } from './lib/gpu-lease.js';
import { createThumbnailer, thumbnailConfig } from './lib/thumbnails.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  applyAssetVersions,
  assetKindFromMime,
  assetVersionFromStat,
  createGzipCache,
  fileEtag,
  fingerprintEtag,
  gzipBuffer,
  isNotModified,
  negotiateEncoding,
  parseBytesRange,
  rangeIsFresh,
  requestAssetVersion,
  shouldCompress,
  staticCacheControl,
} from './lib/http-send.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const STORE_DIR = path.join(ROOT, 'store');
const PROMPT_SETTINGS_FILE = path.join(STORE_DIR, 'prompt-settings.json');
const GENERATED_PREFERENCES_FILE = path.join(STORE_DIR, 'generated-preferences.json');
const VIDEO_PREFERENCES_FILE = path.join(STORE_DIR, 'video-preferences.json');
const GENERATED_METADATA_FILE = path.join(STORE_DIR, 'generated-metadata.json');
const CATALOG_METADATA_FILE = path.join(STORE_DIR, 'catalog-metadata.json');
const CLOTHES_DIR = path.join(STORE_DIR, 'clothes');
const CHARACTERS_DIR = path.join(STORE_DIR, 'characters');
const GENERATED_DIR = path.join(STORE_DIR, 'generated');
const VIDEOS_DIR = path.join(STORE_DIR, 'videos');
// 着替えなし（キャラの元画像）を服一覧に並べるための疑似的な服ID
const CHARACTER_DRESS_ID = '__character__';
const PORT = Number(process.env.PORT || 3000);
const gpuLease = createLeaseSession({
  freeGpuMemory: () => freeComfyMemoryIfIdle(),
});
const generationQueue = createGenerationJobQueue({
  execute: (job, report) => executeGenerationJob(job, report),
});

// ---------------------------------------------------------------------------
// Video (FastH3 I2V) jobs: simple in-memory queue.
// ---------------------------------------------------------------------------
const VIDEO_JOBS_MAX_RECENT = 30;
const videoJobs = [];
let videoProcessing = false;

function publicVideoJob(job) {
  return {
    id: job.id,
    character: job.character,
    dress: job.dress,
    sourceFile: job.sourceFile,
    seconds: job.seconds ?? null,
    loop: Boolean(job.loop),
    seed: job.generatorJob?.seed ?? null,
    status: job.status,
    promptId: job.promptId || null,
    createdAt: job.createdAt,
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null,
    result: job.result || null,
    error: job.error || null,
  };
}

function videoSnapshot() {
  const active = videoJobs.filter((j) => j.status === 'queued' || j.status === 'running');
  const recent = videoJobs.filter((j) => j.status !== 'queued' && j.status !== 'running')
    .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0))
    .slice(0, VIDEO_JOBS_MAX_RECENT);
  return {
    available: true,
    observedAt: new Date().toISOString(),
    counts: {
      queued: active.filter((j) => j.status === 'queued').length,
      running: active.filter((j) => j.status === 'running').length,
      totalActive: active.length,
      recent: recent.length,
    },
    jobs: [...active, ...recent].map(publicVideoJob),
  };
}

function enqueueVideoJob(payload) {
  const existing = videoJobs.find((j) => j.status !== 'failed' && j.status !== 'cancelled'
    && j.character === payload.character && j.dress === payload.dress && j.sourceFile === payload.sourceFile
    && Number(j.seconds ?? 5) === Number(payload.seconds ?? 5)
    && Boolean(j.loop) === Boolean(payload.loop)
    && (j.generatorJob?.seed ?? null) === (payload.generatorJob?.seed ?? null)
    && String(j.generatorJob?.prompt ?? '') === String(payload.generatorJob?.prompt ?? ''));
  if (existing && (existing.status === 'queued' || existing.status === 'running')) {
    return { job: publicVideoJob(existing), duplicate: true };
  }
  const job = {
    id: randomUUID(),
    ...payload,
    status: 'queued',
    promptId: null,
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    result: null,
    error: null,
  };
  videoJobs.push(job);
  void pumpVideoJobs();
  return { job: publicVideoJob(job), duplicate: false };
}

async function pumpVideoJobs() {
  if (videoProcessing) return;
  videoProcessing = true;
  try {
    while (true) {
      const job = videoJobs.find((j) => j.status === 'queued');
      if (!job) break;
      job.status = 'running';
      job.startedAt = job.startedAt || Date.now();
      job.attempts = (job.attempts || 0) + 1;
      try {
        const result = await executeVideoJob(job);
        job.status = 'completed';
        job.finishedAt = Date.now();
        job.result = result;
      } catch (error) {
        const code = error?.code || 'video_failed';
        if ((code === 'gpu_busy' || code === 'comfy_unavailable') && (job.attempts || 0) < 60) {
          // GPU が空くまで少し待って再試行（画像生成と同じく待つ）
          job.status = 'queued';
          job.error = { message: String(error?.message || error).slice(0, 300), code };
          await new Promise((r) => setTimeout(r, 15000));
          continue;
        }
        job.status = 'failed';
        job.finishedAt = Date.now();
        job.error = { message: String(error?.message || error).slice(0, 300), code };
      }
    }
  } finally {
    videoProcessing = false;
    if (videoJobs.some((j) => j.status === 'queued')) void pumpVideoJobs();
  }
}

async function executeVideoJob(job) {
  if (!isMockGenerator()) {
    const launcher = launcherConfig();
    const ready = await checkComfyuiHttp(comfyuiTarget().base);
    if (!ready) {
      if (launcher.enabled && (launcher.autoStart || isEnsureInProgress())) {
        const ensured = await ensureAndWait();
        if (ensured.phase !== 'ready' && ensured.phase !== 'already_running') {
          throw unavailableError(`ComfyUI を起動できませんでした: ${ensured.message}`);
        }
      } else if (isEnsureInProgress()) {
        throw unavailableError('ComfyUI 起動中です。起動が終わってから再開してください');
      } else {
        throw unavailableError('ComfyUI が応答していません');
      }
    }
  }
  const run = async () => {
    const submitted = await submitVideoJob(job.generatorJob);
    job.promptId = submitted.promptId || null;
    return collectVideoJob(job.generatorJob, submitted);
  };
  const result = isMockGenerator() ? await run() : await gpuLease.withLease(run);
  noteGenerationFinished();
  return finalizeVideoJob(job, result);
}

// 過去の生成では同じファイル名への上書きで重複エントリが残るため、実ファイルごとに寄せる
function uniqueVideoItems(items) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  return items.filter((item) => {
    const file = item?.file;
    if (!file || seen.has(file)) return false;
    seen.add(file);
    return true;
  });
}

function finalizeVideoJob(job, result) {
  const outDir = job.outDir;
  const filePath = path.join(outDir, result.file);
  const createdAt = fs.existsSync(filePath) ? fs.statSync(filePath).mtime.toISOString() : new Date().toISOString();
  const metaPath = path.join(outDir, '_videos.json');
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch { meta = {}; }
  const key = job.sourceFile;
  meta[key] ??= [];
  meta[key].unshift({
    file: result.file,
    createdAt,
    sourceFile: job.sourceFile,
    promptId: result.promptId || job.promptId || null,
    mock: Boolean(result.mock),
    ...(job.sourceKind ? { sourceKind: job.sourceKind } : {}),
    ...(job.loop ? { loop: true } : {}),
    ...(job.generatorJob?.seed !== undefined && job.generatorJob.seed !== null
      ? { seed: job.generatorJob.seed } : {}),
  });
  // keep latest 10 per source
  meta[key] = uniqueVideoItems(meta[key].slice(0, 10));
  for (const sourceFile of Object.keys(meta)) {
    meta[sourceFile] = uniqueVideoItems(meta[sourceFile]);
  }
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  return {
    status: 'generated',
    mock: Boolean(result.mock),
    loop: Boolean(job.loop),
    ...(job.generatorJob?.seed !== undefined && job.generatorJob.seed !== null
      ? { seed: job.generatorJob.seed } : {}),
    promptId: result.promptId || job.promptId || null,
    file: result.file,
    url: storeUrl(['videos', job.character, result.file], filePath),
    createdAt,
  };
}

function summarizeCharacterVideos(characterId, metadata) {
  const meta = readVideoMeta(characterId);
  const byDress = new Map();
  let count = 0;
  let latestAt = '';
  for (const [sourceFile, items] of Object.entries(meta)) {
    if (!Array.isArray(items)) continue;
    const base = path.basename(String(sourceFile), path.extname(String(sourceFile)));
    const variantId = base.split('__')[0] || base;
    const dressId = metadata?.clothes?.[variantId]?.variantOf || variantId;
    for (const item of items) {
      if (!item?.file) continue;
      if (!fs.existsSync(path.join(VIDEOS_DIR, characterId, item.file))) continue;
      count += 1;
      const createdAt = typeof item.createdAt === 'string' ? item.createdAt : '';
      if (createdAt > latestAt) latestAt = createdAt;
      if (item.sourceKind === 'character') continue;
      if (!isCatalogItemId(dressId)) continue;
      const current = byDress.get(dressId) || { count: 0, latestAt: '' };
      current.count += 1;
      if (createdAt > current.latestAt) current.latestAt = createdAt;
      byDress.set(dressId, current);
    }
  }
  return { count, latestAt, byDress };
}

function readVideoMeta(character) {
  const metaPath = path.join(VIDEOS_DIR, character, '_videos.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const meta = {};
    for (const [sourceFile, items] of Object.entries(parsed)) {
      meta[sourceFile] = uniqueVideoItems(items);
    }
    return meta;
  } catch { return {}; }
}

function listVideosFor(character, sourceFile) {
  const meta = readVideoMeta(character);
  const items = (meta[sourceFile] || []).filter((v) => {
    const p = path.join(VIDEOS_DIR, character, v.file);
    return fs.existsSync(p);
  });
  return items.map((v) => ({
    ...v,
    url: storeUrl(['videos', character, v.file], path.join(VIDEOS_DIR, character, v.file)),
  }));
}
const thumbnails = createThumbnailer({
  storeDir: STORE_DIR,
  ...thumbnailConfig(),
});
const requestContext = new AsyncLocalStorage();
const gzipCache = createGzipCache();
const PUBLIC_ASSET_PATHS = [
  '/style.css',
  '/image-switch.js',
  '/outfit-swipe.js',
  '/character-slideshow.js',
  '/clothes-sort.js',
  '/lazy-cards.js',
  '/generation-pending.js',
  '/app.js',
];

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'heic', 'heif']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const RESERVED_CATALOG_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_REQUEST_BYTES = 12 * 1024 * 1024;
const UPLOAD_TYPES = new Map([
  ['image/png', { ext: 'png', matches: (data) => data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) }],
  ['image/jpeg', { ext: 'jpg', matches: (data) => data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff }],
  ['image/webp', { ext: 'webp', matches: (data) => data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP' }],
  ['image/gif', { ext: 'gif', matches: (data) => ['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6)) }],
  ['image/heic', { ext: 'heic', matches: matchesHeif }],
  ['image/heif', { ext: 'heif', matches: matchesHeif }],
]);

function matchesHeif(data) {
  if (data.length < 16 || data.toString('ascii', 4, 8) !== 'ftyp') return false;
  const boxSize = data.readUInt32BE(0);
  if (boxSize !== 0 && (boxSize < 16 || boxSize > data.length)) return false;
  const brands = data.toString('ascii', 8, Math.min(data.length, boxSize || data.length));
  return ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].some((brand) => brands.includes(brand));
}

// ---------------------------------------------------------------------------
// Catalog: everything is driven by the filesystem, so files added later show up
// as candidates without any manual registration.
//
// Cost shape: one directory read per folder and one stat per file we report, so
// a scan scales with the number of files rather than with characters x outfits.
// The result is cached against directory mtimes, so a reload costs a handful of
// stats instead of thousands. Additions made directly on the drive are still
// picked up, because adding or removing a file changes the parent directory's
// mtime. A file overwritten under the same name is the one case the cache does
// not notice until that directory changes, so the write paths invalidate too.
// ---------------------------------------------------------------------------

function extOf(name) {
  return path.extname(name).slice(1).toLowerCase();
}

function isImage(name) {
  return IMAGE_EXTS.has(extOf(name));
}

const COLLATOR = new Intl.Collator('ja', { numeric: true });
const CATALOG_CACHE = { key: null, value: null };

function readEntries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
}

// Dirents already carry the entry type, so a regular file needs no stat.
// Symlinks keep the old behaviour of following the link.
function isReportableFile(dir, entry) {
  if (entry.isFile()) return true;
  if (entry.isSymbolicLink()) {
    try {
      return fs.statSync(path.join(dir, entry.name)).isFile();
    } catch {
      return false;
    }
  }
  return false;
}

function invalidateCatalogCache() {
  CATALOG_CACHE.key = null;
}

// Cheap change signal: mtimeMs of folders, metadata, and character/clothes image
// files. Directory mtimes do not change when a file is overwritten in place, so
// we also stamp those source images. Generated files get unique names and are
// not stamped individually.
function catalogFingerprint() {
  const parts = [];
  const stamp = (target) => {
    try {
      parts.push(`${target}=${fs.statSync(target).mtimeMs}`);
    } catch {
      parts.push(`${target}=missing`);
    }
  };
  const stampImageFiles = (dir, intoDirectories = false) => {
    for (const entry of readEntries(dir) ?? []) {
      if (entry.isDirectory()) {
        if (intoDirectories) stampImageFiles(path.join(dir, entry.name), false);
        continue;
      }
      if (isImage(entry.name)) stamp(path.join(dir, entry.name));
    }
  };
  for (const file of [CLOTHES_DIR, CHARACTERS_DIR, GENERATED_DIR, VIDEOS_DIR,
    PROMPT_SETTINGS_FILE, GENERATED_PREFERENCES_FILE, VIDEO_PREFERENCES_FILE, GENERATED_METADATA_FILE, CATALOG_METADATA_FILE]) {
    stamp(file);
  }
  for (const parent of [CHARACTERS_DIR, GENERATED_DIR, VIDEOS_DIR]) {
    for (const entry of readEntries(parent) ?? []) {
      if (entry.isDirectory()) stamp(path.join(parent, entry.name));
    }
  }
  stampImageFiles(CLOTHES_DIR);
  stampImageFiles(CHARACTERS_DIR, true);
  return parts.join('|');
}

function storeUrl(parts, filePathOrStat) {
  const pathname = `/store/${parts.map((part) => encodeURIComponent(part)).join('/')}`;
  try {
    const stat = filePathOrStat && typeof filePathOrStat.mtimeMs === 'number'
      ? filePathOrStat
      : filePathOrStat
        ? fs.statSync(filePathOrStat)
        : null;
    if (stat) return `${pathname}?v=${assetVersionFromStat(stat)}`;
  } catch {
    // ファイルが取れなければクエリなしで返す
  }
  return pathname;
}

function isCatalogItemId(id) {
  return typeof id === 'string'
    && id.length > 0
    && id.length <= 255
    && id !== '.'
    && id !== '..'
    && !RESERVED_CATALOG_IDS.has(id)
    && !/[\\/\0-\x1f\x7f]/.test(id);
}

function naturalSort(a, b) {
  return COLLATOR.compare(a, b);
}

function findCharacterImage(charactersDir, id, topEntries = null) {
  const entries = topEntries ?? readEntries(charactersDir);
  const directImage = (entries ?? [])
    .filter((entry) => isReportableFile(charactersDir, entry)
      && isImage(entry.name)
      && path.basename(entry.name, path.extname(entry.name)) === id)
    .sort((a, b) => a.name.localeCompare(b.name))[0];

  if (directImage) {
    const filePath = path.join(charactersDir, directImage.name);
    return {
      filePath,
      url: storeUrl(['characters', directImage.name], filePath),
    };
  }

  const characterDir = path.join(charactersDir, id);
  const inner = readEntries(characterDir);
  if (!inner) return null; // missing, or not a directory
  const files = inner
    .filter((entry) => isReportableFile(characterDir, entry) && isImage(entry.name))
    .map((entry) => entry.name);
  const icon = files.find((f) => f.toLowerCase().startsWith('icon.')) ?? files[0] ?? null;
  if (!icon) return null;

  const filePath = path.join(characterDir, icon);
  return {
    filePath,
    url: storeUrl(['characters', id, icon], filePath),
  };
}

// One directory read per character folder. Generated filenames carry the outfit
// id before the "__" separator, so the lookup below is a map hit rather than a
// second pass over the folder.
function generatedIndex(generatedDir) {
  const byVariant = new Map();
  for (const entry of readEntries(generatedDir) ?? []) {
    if (!isImage(entry.name) || !isReportableFile(generatedDir, entry)) continue;
    const base = path.basename(entry.name, path.extname(entry.name));
    const variantId = base.split('__')[0] || base;
    if (!byVariant.has(variantId)) byVariant.set(variantId, []);
    const stat = fs.statSync(path.join(generatedDir, entry.name));
    byVariant.get(variantId).push({
      file: entry.name,
      createdAt: stat.mtime.toISOString(),
      stat,
    });
  }
  return byVariant;
}

function generatedFiles(generatedDir, dressId) {
  return (generatedIndex(generatedDir).get(dressId) ?? [])
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function readGeneratedPreferences() {
  if (!fs.existsSync(GENERATED_PREFERENCES_FILE)) return {};
  const preferences = JSON.parse(fs.readFileSync(GENERATED_PREFERENCES_FILE, 'utf8'));
  if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) {
    throw new Error('Invalid generated image preferences');
  }
  for (const [characterId, clothes] of Object.entries(preferences)) {
    if (!SAFE_ID.test(characterId) || !clothes || typeof clothes !== 'object' || Array.isArray(clothes)) {
      throw new Error('Invalid generated image preferences');
    }
    for (const [dressId, file] of Object.entries(clothes)) {
      if (!SAFE_ID.test(dressId) || typeof file !== 'string' || path.basename(file) !== file
        || !isImage(file)) {
        throw new Error('Invalid generated image preferences');
      }
    }
  }
  return preferences;
}

function writeGeneratedPreferences(preferences) {
  fs.mkdirSync(STORE_DIR, { recursive: true });
  const temporaryFile = `${GENERATED_PREFERENCES_FILE}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryFile, JSON.stringify(preferences, null, 2), 'utf8');
    fs.renameSync(temporaryFile, GENERATED_PREFERENCES_FILE);
    invalidateCatalogCache();
  } finally {
    if (fs.existsSync(temporaryFile)) fs.unlinkSync(temporaryFile);
  }
}

// 服ごとにステージのサムネ動画として表示するファイル（未指定なら最新の動画）
function isVideoFile(file) {
  return typeof file === 'string'
    && path.basename(file) === file
    && /\.(mp4|webm|mov)(\.txt)?$/i.test(file);
}

function readVideoPreferences() {
  if (!fs.existsSync(VIDEO_PREFERENCES_FILE)) return {};
  const preferences = JSON.parse(fs.readFileSync(VIDEO_PREFERENCES_FILE, 'utf8'));
  if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) {
    throw new Error('Invalid video preferences');
  }
  for (const [characterId, clothes] of Object.entries(preferences)) {
    if (!SAFE_ID.test(characterId) || !clothes || typeof clothes !== 'object' || Array.isArray(clothes)) {
      throw new Error('Invalid video preferences');
    }
    for (const [dressId, file] of Object.entries(clothes)) {
      if (!SAFE_ID.test(dressId) || !isVideoFile(file)) {
        throw new Error('Invalid video preferences');
      }
    }
  }
  return preferences;
}

function writeVideoPreferences(preferences) {
  fs.mkdirSync(STORE_DIR, { recursive: true });
  const temporaryFile = `${VIDEO_PREFERENCES_FILE}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryFile, JSON.stringify(preferences, null, 2), 'utf8');
    fs.renameSync(temporaryFile, VIDEO_PREFERENCES_FILE);
    invalidateCatalogCache();
  } finally {
    if (fs.existsSync(temporaryFile)) fs.unlinkSync(temporaryFile);
  }
}

function validateGeneratedMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid generated image metadata');
  }
  const metadata = {};
  for (const [characterId, clothes] of Object.entries(value)) {
    if (!SAFE_ID.test(characterId) || !clothes || typeof clothes !== 'object' || Array.isArray(clothes)) {
      throw new Error('Invalid generated image metadata');
    }
    metadata[characterId] = {};
    for (const [dressId, images] of Object.entries(clothes)) {
      if (!SAFE_ID.test(dressId) || !images || typeof images !== 'object' || Array.isArray(images)) {
        throw new Error('Invalid generated image metadata');
      }
      metadata[characterId][dressId] = {};
      for (const [file, settings] of Object.entries(images)) {
        const hasPromptParts = settings?.characterPrompt !== undefined || settings?.dressPrompt !== undefined;
        if (path.basename(file) !== file || !isImage(file)
          || !settings || typeof settings !== 'object' || Array.isArray(settings)
          || typeof settings.prompt !== 'string' || settings.prompt.length > 10000
          || (hasPromptParts && (
            typeof settings.characterPrompt !== 'string' || settings.characterPrompt.length > 10000
            || typeof settings.dressPrompt !== 'string' || settings.dressPrompt.length > 10000
          ))
          || !(settings.seed === null || (Number.isSafeInteger(settings.seed) && settings.seed >= 0))
          || !(settings.disableLora === undefined || settings.disableLora === null
            || typeof settings.disableLora === 'boolean')) {
          throw new Error('Invalid generated image metadata');
        }
        metadata[characterId][dressId][file] = {
          prompt: settings.prompt,
          ...(hasPromptParts ? {
            characterPrompt: settings.characterPrompt,
            dressPrompt: settings.dressPrompt,
          } : {}),
          seed: settings.seed,
          disableLora: settings.disableLora ?? null,
        };
      }
    }
  }
  return metadata;
}

function readGeneratedMetadata() {
  if (!fs.existsSync(GENERATED_METADATA_FILE)) return {};
  return validateGeneratedMetadata(JSON.parse(fs.readFileSync(GENERATED_METADATA_FILE, 'utf8')));
}

function writeGeneratedMetadata(metadata) {
  const validated = validateGeneratedMetadata(metadata);
  fs.mkdirSync(STORE_DIR, { recursive: true });
  const temporaryFile = `${GENERATED_METADATA_FILE}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryFile, JSON.stringify(validated, null, 2), 'utf8');
    fs.renameSync(temporaryFile, GENERATED_METADATA_FILE);
    invalidateCatalogCache();
  } finally {
    if (fs.existsSync(temporaryFile)) fs.unlinkSync(temporaryFile);
  }
}

function readCatalogMetadata() {
  if (!fs.existsSync(CATALOG_METADATA_FILE)) {
    return { characters: {}, clothes: {}, characterGroups: [], clothesGroups: [] };
  }
  const metadata = JSON.parse(fs.readFileSync(CATALOG_METADATA_FILE, 'utf8'));
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new Error('Invalid catalog metadata');
  }
  for (const type of ['characters', 'clothes']) {
    const items = metadata[type] ?? {};
    if (!items || typeof items !== 'object' || Array.isArray(items)) {
      throw new Error('Invalid catalog metadata');
    }
    for (const [id, item] of Object.entries(items)) {
      if (!isCatalogItemId(id) || !item || typeof item !== 'object' || Array.isArray(item)
        || typeof item.alias !== 'string' || typeof item.group !== 'string'
        || item.alias.length > 100 || item.group.length > 100
        || (item.variantOf !== undefined && !isCatalogItemId(item.variantOf))) {
        throw new Error('Invalid catalog metadata');
      }
    }
  }
  for (const type of ['characterGroups', 'clothesGroups']) {
    const groups = metadata[type] ?? [];
    if (!Array.isArray(groups) || groups.some((group) => typeof group !== 'string'
      || !group.trim() || group.length > 100)) {
      throw new Error('Invalid catalog metadata');
    }
  }
  return {
    characters: metadata.characters ?? {},
    clothes: metadata.clothes ?? {},
    characterGroups: metadata.characterGroups ?? [],
    clothesGroups: metadata.clothesGroups ?? [],
  };
}

function writeCatalogMetadata(metadata) {
  fs.mkdirSync(STORE_DIR, { recursive: true });
  const temporaryFile = `${CATALOG_METADATA_FILE}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryFile, JSON.stringify(metadata, null, 2), 'utf8');
    fs.renameSync(temporaryFile, CATALOG_METADATA_FILE);
    invalidateCatalogCache();
  } finally {
    if (fs.existsSync(temporaryFile)) fs.unlinkSync(temporaryFile);
  }
}

function scanCatalog() {
  const key = catalogFingerprint();
  if (key === CATALOG_CACHE.key) return CATALOG_CACHE.value;

  const generatedPreferences = readGeneratedPreferences();
  const videoPreferences = readVideoPreferences();
  const metadata = readCatalogMetadata();

  const clothingImages = [];
  for (const entry of readEntries(CLOTHES_DIR) ?? []) {
    if (!isImage(entry.name) || !isReportableFile(CLOTHES_DIR, entry)) continue;
    const id = path.basename(entry.name, path.extname(entry.name));
    if (!isCatalogItemId(id)) continue;
    const item = metadata.clothes[id] ?? {};
    clothingImages.push({
      id,
      name: item.alias || id.slice(0, 100),
      group: item.group || '',
      variantOf: item.variantOf || null,
      url: storeUrl(['clothes', entry.name], path.join(CLOTHES_DIR, entry.name)),
    });
  }
  clothingImages.sort((a, b) => naturalSort(a.id, b.id));
  const clothingById = new Map(clothingImages.map((item) => [item.id, item]));
  const clothingGroups = new Map();
  for (const image of clothingImages) {
    const declaredOutfit = image.variantOf;
    const outfitId = declaredOutfit && clothingById.has(declaredOutfit) ? declaredOutfit : image.id;
    if (!clothingGroups.has(outfitId)) clothingGroups.set(outfitId, []);
    clothingGroups.get(outfitId).push(image);
  }
  const clothes = [...clothingGroups.entries()].map(([id, variants]) => {
    const primary = variants.find((variant) => variant.id === id) || variants[0];
    const outfitVariants = variants.map((variant) => ({
      id: variant.id,
      name: variant.name,
      url: variant.url,
    }));
    return {
      ...primary,
      id: primary.id,
      variants: outfitVariants,
    };
  }).sort((a, b) => naturalSort(a.id, b.id));

  const characterEntries = readEntries(CHARACTERS_DIR) ?? [];
  const characterIds = new Set();
  for (const entry of characterEntries) {
    if (entry.isDirectory()) {
      if (isCatalogItemId(entry.name)) characterIds.add(entry.name);
    } else if (isImage(entry.name) && isReportableFile(CHARACTERS_DIR, entry)) {
      const id = path.basename(entry.name, path.extname(entry.name));
      if (SAFE_ID.test(id)) characterIds.add(id);
    }
  }

  const characters = [];
  const dressVideoStats = new Map();
  for (const id of characterIds) {
    const characterImage = findCharacterImage(CHARACTERS_DIR, id, characterEntries);
    const index = generatedIndex(path.join(GENERATED_DIR, id));
    const generated = {};
    for (const dress of clothes) {
      const variantIds = [dress.id, ...dress.variants.map((variant) => variant.id).filter((variantId) => variantId !== dress.id)];
      const primaryFile = variantIds.map((variantId) => generatedPreferences[id]?.[variantId]).find(Boolean);
      const seen = new Map();
      for (const variantId of variantIds) {
        for (const image of index.get(variantId) ?? []) seen.set(image.file, image);
      }
      const versions = [...seen.values()]
        .sort((a, b) => Number(b.file === primaryFile) - Number(a.file === primaryFile)
          || b.createdAt.localeCompare(a.createdAt))
        .map((image) => ({
          file: image.file,
          url: storeUrl(['generated', id, image.file], image.stat || path.join(GENERATED_DIR, id, image.file)),
          createdAt: image.createdAt,
          primary: image.file === primaryFile,
        }));
      // 未生成の服はキーごと省略する（クライアントは欠落を空配列として扱う）
      if (versions.length) generated[dress.id] = versions;
    }

    const item = metadata.characters[id] ?? {};
    const video = summarizeCharacterVideos(id, metadata);
    for (const [dressId, stat] of video.byDress) {
      const agg = dressVideoStats.get(dressId) || { count: 0, latestAt: '' };
      agg.count += stat.count;
      if (stat.latestAt > agg.latestAt) agg.latestAt = stat.latestAt;
      dressVideoStats.set(dressId, agg);
    }
    characters.push({
      id,
      name: item.alias || id.slice(0, 100),
      group: item.group || '',
      iconUrl: characterImage?.url ?? null,
      generated,
      registeredAt: characterImage ? fs.statSync(characterImage.filePath).mtime.toISOString() : null,
      stageVideo: videoPreferences[id] ?? {},
      videoCount: video.count,
      latestVideoAt: video.latestAt || null,
    });
  }
  characters.sort((a, b) => naturalSort(a.id, b.id));

  // 服ごとの生成回数（全キャラの生成画像枚数の合計）。並び替え用。カタログキャッシュと一緒に更新される
  const generatedCounts = new Map();
  for (const character of characters) {
    for (const [dressId, versions] of Object.entries(character.generated || {})) {
      if (!Array.isArray(versions) || !versions.length) continue;
      generatedCounts.set(dressId, (generatedCounts.get(dressId) || 0) + versions.length);
    }
  }
  for (const dress of clothes) {
    const video = dressVideoStats.get(dress.id);
    dress.generatedCount = generatedCounts.get(dress.id) || 0;
    dress.videoCount = video?.count || 0;
    dress.latestVideoAt = video?.latestAt || null;
  }

  const result = {
    clothes,
    clothingImages,
    characters,
    groups: {
      characters: metadata.characterGroups,
      clothes: metadata.clothesGroups,
    },
  };
  CATALOG_CACHE.key = key;
  CATALOG_CACHE.value = result;
  return result;
}

function hasVideoPartFields(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && (
    Object.hasOwn(value, 'description') || Object.hasOwn(value, 'soundscape') || Object.hasOwn(value, 'music')
  );
}

function normalizeVideoParts(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidPromptSettings(`Invalid video prompt parts for ${label}`);
  }
  const parts = {};
  for (const key of ['description', 'soundscape', 'music']) {
    const text = value[key] === undefined ? '' : value[key];
    if (typeof text !== 'string' || text.length > 10000) {
      throw invalidPromptSettings(`Invalid video prompt parts for ${label}`);
    }
    parts[key] = text;
  }
  return parts;
}

function videoPartsFromPreset(preset) {
  if (hasVideoPartFields(preset)) return normalizeVideoParts(preset, 'preset');
  if (typeof preset.prompt === 'string') return splitVideoPrompt(preset.prompt);
  throw invalidPromptSettings('Invalid prompt preset');
}

function videoPartsFromLegacy(parts, promptText, label) {
  if (hasVideoPartFields(parts)) return normalizeVideoParts(parts, label);
  if (typeof promptText === 'string') return splitVideoPrompt(promptText);
  throw invalidPromptSettings(`Invalid video prompt parts for ${label}`);
}

function videoPartsFromAnimateBody(body) {
  if (!hasVideoPartFields(body)) return null;
  return normalizeVideoParts({
    description: body.description,
    soundscape: body.soundscape,
    music: body.music,
  }, 'animate');
}

function invalidPromptSettings(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function validatePromptSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !Array.isArray(value.presets)
    || !value.clothes || typeof value.clothes !== 'object' || Array.isArray(value.clothes)
    || (value.characters !== undefined && (typeof value.characters !== 'object' || Array.isArray(value.characters)))
    || (value.video !== undefined && (typeof value.video !== 'object' || Array.isArray(value.video)))) {
    throw invalidPromptSettings('Invalid prompt settings');
  }

  const presetIds = new Set();
  const presets = value.presets.map((preset) => {
    if (!preset || typeof preset !== 'object' || typeof preset.id !== 'string' || !SAFE_ID.test(preset.id)
      || presetIds.has(preset.id) || typeof preset.name !== 'string'
      || !preset.name.trim() || preset.name.length > 100
      || (preset.scope !== undefined && !['character', 'dress', 'video'].includes(preset.scope))) {
      throw invalidPromptSettings('Invalid prompt preset');
    }
    const scope = preset.scope ?? 'dress';
    presetIds.add(preset.id);
    if (scope === 'video') {
      const parts = videoPartsFromPreset(preset);
      const prompt = assembleVideoPrompt(parts) || (typeof preset.prompt === 'string' ? preset.prompt : '');
      if (prompt.length > 20000) throw invalidPromptSettings('Invalid prompt preset');
      return {
        id: preset.id,
        name: preset.name.trim(),
        prompt,
        scope,
        description: parts.description,
        soundscape: parts.soundscape,
        music: parts.music,
      };
    }
    if (typeof preset.prompt !== 'string' || preset.prompt.length > 10000) {
      throw invalidPromptSettings('Invalid prompt preset');
    }
    return { id: preset.id, name: preset.name.trim(), prompt: preset.prompt, scope };
  });

  function normalizePromptEntry(entries, label, scope) {
    const normalized = {};
    for (const [id, settings] of Object.entries(entries || {})) {
      if (!SAFE_ID.test(id) || !settings || typeof settings !== 'object' || Array.isArray(settings)
        || !['shared', 'default', 'saved', 'last', 'preset'].includes(settings.source ?? 'shared')) {
        throw invalidPromptSettings(`Invalid prompt settings for ${label}: ${id}`);
      }
      let source = settings.source ?? 'shared';
      if (scope === 'character' && source === 'default') source = 'shared';
      if (source === 'preset' && !presetIds.has(settings.presetId)) {
        throw invalidPromptSettings(`Unknown prompt preset for ${label}: ${id}`);
      }
      if (source === 'preset'
        && presets.find((preset) => preset.id === settings.presetId)?.scope !== scope) {
        source = 'shared';
      }
      if (settings.lastPrompt !== undefined
        && (typeof settings.lastPrompt !== 'string' || settings.lastPrompt.length > 10000)) {
        throw invalidPromptSettings(`Invalid last prompt for ${label}: ${id}`);
      }
      if (settings.savedPrompt !== undefined
        && (typeof settings.savedPrompt !== 'string' || settings.savedPrompt.length > 10000)) {
        throw invalidPromptSettings(`Invalid saved prompt for ${label}: ${id}`);
      }
      normalized[id] = {
        source,
        ...(source === 'preset' ? { presetId: settings.presetId } : {}),
        ...(settings.lastPrompt !== undefined ? { lastPrompt: settings.lastPrompt } : {}),
        ...(settings.savedPrompt !== undefined ? { savedPrompt: settings.savedPrompt } : {}),
      };
    }
    return normalized;
  }

  const clothes = normalizePromptEntry(value.clothes, 'clothes', 'dress');
  const characters = normalizePromptEntry(value.characters, 'characters', 'character');

  const videoInput = value.video && typeof value.video === 'object' ? value.video : {};
  let videoSource = ['shared', 'default', 'saved', 'last', 'preset'].includes(videoInput.source ?? 'default')
    ? (videoInput.source ?? 'default')
    : 'default';
  if (videoSource === 'preset' && !presetIds.has(videoInput.presetId)) videoSource = 'default';
  if (videoSource === 'preset' && presets.find((preset) => preset.id === videoInput.presetId)?.scope !== 'video') {
    videoSource = 'default';
  }
  if (videoInput.lastPrompt !== undefined && (typeof videoInput.lastPrompt !== 'string' || videoInput.lastPrompt.length > 20000)) {
    throw invalidPromptSettings('Invalid last prompt for video');
  }
  if (videoInput.savedPrompt !== undefined && (typeof videoInput.savedPrompt !== 'string' || videoInput.savedPrompt.length > 20000)) {
    throw invalidPromptSettings('Invalid saved prompt for video');
  }
  const saved = videoInput.saved !== undefined || videoInput.savedPrompt !== undefined
    ? videoPartsFromLegacy(videoInput.saved, videoInput.savedPrompt, 'saved video prompt')
    : undefined;
  const last = videoInput.last !== undefined || videoInput.lastPrompt !== undefined
    ? videoPartsFromLegacy(videoInput.last, videoInput.lastPrompt, 'last video prompt')
    : undefined;
  const video = {
    source: videoSource,
    ...(videoSource === 'preset' ? { presetId: videoInput.presetId } : {}),
    ...(saved ? { saved, savedPrompt: assembleVideoPrompt(saved) } : {}),
    ...(last ? { last, lastPrompt: assembleVideoPrompt(last) } : {}),
  };

  return { presets, clothes, characters, video };
}

function readPromptSettings() {
  if (!fs.existsSync(PROMPT_SETTINGS_FILE)) return { presets: [], clothes: {}, characters: {}, video: { source: 'default' } };
  try {
    return validatePromptSettings(JSON.parse(fs.readFileSync(PROMPT_SETTINGS_FILE, 'utf8')));
  } catch (error) {
    error.statusCode = 500;
    throw error;
  }
}

function writePromptSettings(settings) {
  const validated = validatePromptSettings(settings);
  fs.mkdirSync(STORE_DIR, { recursive: true });
  const temporaryFile = `${PROMPT_SETTINGS_FILE}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryFile, JSON.stringify(validated, null, 2), 'utf8');
    fs.renameSync(temporaryFile, PROMPT_SETTINGS_FILE);
    invalidateCatalogCache();
  } finally {
    if (fs.existsSync(temporaryFile)) fs.unlinkSync(temporaryFile);
  }
  return validated;
}

function findGeneratedImage(character, dress, file) {
  const generatedDir = path.join(STORE_DIR, 'generated', character);
  if (typeof file !== 'string' || path.basename(file) !== file) return null;
  return generatedFilesForOutfit(generatedDir, dress).find((image) => image.file === file) ?? null;
}

function generatedFilesForOutfit(generatedDir, dressId) {
  const index = generatedIndex(generatedDir);
  return [...new Map(clothingVariantIds(dressId).flatMap((variantId) => index.get(variantId) ?? [])
    .map((image) => [image.file, image])).values()]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function clothingVariantIds(dressId) {
  const metadata = readCatalogMetadata();
  const existingIds = readCatalogIds(CLOTHES_DIR);
  const rootId = metadata.clothes[dressId]?.variantOf || dressId;
  const variants = existingIds.filter((id) => (
    id === rootId || metadata.clothes[id]?.variantOf === rootId
  ));
  return variants.includes(dressId) ? [dressId, ...variants.filter((id) => id !== dressId)] : [dressId];
}

function generatedImageOwner(character, dressId, file) {
  const ids = clothingVariantIds(dressId);
  const generatedDir = path.join(STORE_DIR, 'generated', character);
  return ids.find((id) => generatedFiles(generatedDir, id).some((image) => image.file === file)) || dressId;
}

function validateGeneratedImageRequest(body) {
  const { character, dress, file } = body ?? {};
  if (!SAFE_ID.test(character ?? '') || !SAFE_ID.test(dress ?? '')) {
    return { error: 'character/dress id must be alphanumeric' };
  }
  if (typeof file !== 'string' || path.basename(file) !== file) {
    return { error: 'file must be a generated image filename' };
  }
  return { character, dress, file };
}

function handleGeneratedSelection(res, body) {
  const request = validateGeneratedImageRequest(body);
  if (request.error) return json(res, 400, { error: request.error });
  if (!findGeneratedImage(request.character, request.dress, request.file)) {
    return json(res, 404, { error: 'generated image not found' });
  }

  const preferences = readGeneratedPreferences();
  preferences[request.character] ??= {};
  const owner = generatedImageOwner(request.character, request.dress, request.file);
  preferences[request.character][owner] = request.file;
  preferences[request.character][request.dress] = request.file;
  writeGeneratedPreferences(preferences);
  return json(res, 200, { character: request.character, dress: request.dress, file: request.file });
}

function handleVideoSelection(res, body) {
  const { character, dress, file, sourceFile } = body ?? {};
  if (!SAFE_ID.test(character ?? '') || !SAFE_ID.test(dress ?? '')) {
    return json(res, 400, { error: 'character/dress id must be alphanumeric' });
  }

  const preferences = readVideoPreferences();
  if (file === null) {
    if (preferences[character]?.[dress]) {
      delete preferences[character][dress];
      if (!Object.keys(preferences[character]).length) delete preferences[character];
    }
    writeVideoPreferences(preferences);
    return json(res, 200, { character, dress, file: null });
  }

  if (!isVideoFile(file)
    || typeof sourceFile !== 'string'
    || path.basename(sourceFile) !== sourceFile) {
    return json(res, 400, { error: 'file/sourceFile must be a filename' });
  }
  if (dress === CHARACTER_DRESS_ID) {
    const characterImage = findCharacterImage(CHARACTERS_DIR, character);
    if (!characterImage || path.basename(characterImage.filePath) !== sourceFile) {
      return json(res, 404, { error: 'character image not found' });
    }
  } else if (!findGeneratedImage(character, dress, sourceFile)) {
    return json(res, 404, { error: 'generated image not found' });
  }
  if (!listVideosFor(character, sourceFile).some((video) => video.file === file)) {
    return json(res, 404, { error: 'video not found' });
  }

  preferences[character] ??= {};
  preferences[character][dress] = file;
  writeVideoPreferences(preferences);
  return json(res, 200, { character, dress, file });
}

function handleDeleteGeneratedImage(res, body) {
  const request = validateGeneratedImageRequest(body);
  if (request.error) return json(res, 400, { error: request.error });
  if (!findGeneratedImage(request.character, request.dress, request.file)) {
    return json(res, 404, { error: 'generated image not found' });
  }

  const preferences = readGeneratedPreferences();
  const metadata = readGeneratedMetadata();
  const owner = generatedImageOwner(request.character, request.dress, request.file);
  const generatedPath = path.join(GENERATED_DIR, request.character, request.file);
  thumbnails.removeFor(generatedPath);
  fs.unlinkSync(generatedPath);
  invalidateCatalogCache();
  let preferencesChanged = false;
  for (const variantId of clothingVariantIds(request.dress)) {
    if (preferences[request.character]?.[variantId] === request.file) {
      delete preferences[request.character][variantId];
      preferencesChanged = true;
    }
  }
  if (preferencesChanged) {
    if (!Object.keys(preferences[request.character]).length) delete preferences[request.character];
    writeGeneratedPreferences(preferences);
  }
  const imageMetadata = metadata[request.character]?.[owner];
  if (imageMetadata?.[request.file]) {
    delete imageMetadata[request.file];
    if (!Object.keys(imageMetadata).length) delete metadata[request.character][owner];
    if (!Object.keys(metadata[request.character]).length) delete metadata[request.character];
    writeGeneratedMetadata(metadata);
  }
  return json(res, 200, { character: request.character, dress: request.dress, file: request.file });
}

function handleGetGeneratedSettings(res, query) {
  const request = validateGeneratedImageRequest({
    character: query.get('character'),
    dress: query.get('dress'),
    file: query.get('file'),
  });
  if (request.error) return json(res, 400, { error: request.error });
  if (!findGeneratedImage(request.character, request.dress, request.file)) {
    return json(res, 404, { error: 'generated image not found' });
  }
  const metadata = readGeneratedMetadata();
  const owner = generatedImageOwner(request.character, request.dress, request.file);
  const settings = metadata[request.character]?.[request.dress]?.[request.file]
    ?? metadata[request.character]?.[owner]?.[request.file];
  return json(res, 200, settings ?? {
    prompt: null,
    characterPrompt: null,
    dressPrompt: null,
    seed: null,
    disableLora: null,
  });
}

async function handleAnimate(res, body) {
  const request = validateGeneratedImageRequest(body);
  if (request.error) return json(res, 400, { error: request.error });
  const isCharacterSource = request.dress === CHARACTER_DRESS_ID;
  let imagePath;
  let imageStem;
  if (isCharacterSource) {
    const characterImage = findCharacterImage(CHARACTERS_DIR, request.character);
    if (!characterImage || path.basename(characterImage.filePath) !== request.file) {
      return json(res, 404, { error: 'character image not found' });
    }
    imagePath = characterImage.filePath;
    imageStem = request.character;
  } else {
    const image = findGeneratedImage(request.character, request.dress, request.file);
    if (!image) return json(res, 404, { error: 'generated image not found' });
    imagePath = path.join(STORE_DIR, 'generated', request.character, image.file);
    imageStem = path.basename(request.file, path.extname(request.file));
  }

  const loop = body?.loop === true || body?.loop === 'true';
  const parts = videoPartsFromAnimateBody(body);
  const assembled = parts ? assembleVideoPrompt(parts) : '';
  const basePrompt = assembled
    || (typeof body?.prompt === 'string' && body.prompt.trim() ? body.prompt : '')
    || getDefaultVideoPrompt();

  const defaultSeconds = getDefaultVideoSeconds();
  const rawSeconds = body?.seconds;
  const seconds = rawSeconds === undefined || rawSeconds === null || rawSeconds === ''
    ? defaultSeconds
    : Number(rawSeconds);
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 15) {
    return json(res, 400, { error: 'seconds must be between 1 and 15' });
  }
  const rawSeed = body?.seed;
  const seed = rawSeed === undefined || rawSeed === null || rawSeed === ''
    ? undefined
    : Number(rawSeed);
  if (seed !== undefined && (!Number.isSafeInteger(seed) || seed < 0)) {
    return json(res, 400, { error: 'seed must be a non-negative safe integer' });
  }
  const prompt = applyVideoPromptAlignment(basePrompt, { loop, seconds });
  if (prompt.length > 20000) return json(res, 400, { error: 'prompt too long' });

  const outDir = path.join(VIDEOS_DIR, request.character);
  fs.mkdirSync(outDir, { recursive: true });
  const generatorJob = {
    imageFile: imagePath,
    outDir,
    characterId: request.character,
    dressId: request.dress,
    imageStem,
    prompt,
    seconds,
    loop,
    ...(seed !== undefined ? { seed } : {}),
  };

  const { job, duplicate } = enqueueVideoJob({
    character: request.character,
    dress: request.dress,
    sourceFile: request.file,
    sourceKind: isCharacterSource ? 'character' : undefined,
    seconds,
    loop,
    outDir,
    generatorJob,
  });
  if (!duplicate) {
    try {
      const promptSettings = readPromptSettings();
      promptSettings.video ??= { source: 'default' };
      promptSettings.video.last = parts && assembled ? parts : splitVideoPrompt(prompt);
      promptSettings.video.lastPrompt = prompt;
      writePromptSettings(promptSettings);
    } catch (error) {
      console.warn(`動画プロンプトの履歴保存に失敗しました: ${error.message}`);
    }
  }
  return json(res, duplicate ? 200 : 202, { status: duplicate ? 'duplicate' : 'queued', job });
}

// ---------------------------------------------------------------------------
// Generate endpoint: existing file -> serve it; force -> save a new version.
// ---------------------------------------------------------------------------

async function handleGenerate(res, body) {
  const { character, dress, dressVariant, prompt, characterPrompt, dressPrompt, seed, force, disableLora } = body ?? {};
  if (!SAFE_ID.test(character ?? '') || !SAFE_ID.test(dress ?? '')) {
    return json(res, 400, { error: 'character/dress id must be alphanumeric' });
  }
  if (dressVariant !== undefined && !SAFE_ID.test(dressVariant ?? '')) {
    return json(res, 400, { error: 'dressVariant id must be alphanumeric' });
  }
  if (prompt !== undefined && (typeof prompt !== 'string' || prompt.length > 10000)) {
    return json(res, 400, { error: 'prompt must be a string of 10000 characters or fewer' });
  }
  const hasPromptParts = characterPrompt !== undefined || dressPrompt !== undefined;
  if (hasPromptParts && (
    typeof characterPrompt !== 'string' || characterPrompt.length > 10000
    || typeof dressPrompt !== 'string' || dressPrompt.length > 10000
  )) {
    return json(res, 400, { error: 'characterPrompt and dressPrompt must be strings of 10000 characters or fewer' });
  }
  if (force !== undefined && typeof force !== 'boolean') {
    return json(res, 400, { error: 'force must be a boolean' });
  }
  if (disableLora !== undefined && typeof disableLora !== 'boolean') {
    return json(res, 400, { error: 'disableLora must be a boolean' });
  }
  if (seed !== undefined && (!Number.isSafeInteger(seed) || seed < 0)) {
    return json(res, 400, { error: 'seed must be a non-negative safe integer' });
  }

  const actualPrompt = hasPromptParts
    ? [characterPrompt.trim(), dressPrompt.trim()].filter(Boolean).join('\n')
    : prompt ?? getDefaultPrompt();
  if (actualPrompt.length > 10000) {
    return json(res, 400, { error: 'combined prompt must be 10000 characters or fewer' });
  }
  const actualCharacterPrompt = hasPromptParts ? characterPrompt : '';
  const actualDressPrompt = hasPromptParts ? dressPrompt : actualPrompt;
  const charactersDir = path.join(STORE_DIR, 'characters');
  const clothesDir = path.join(STORE_DIR, 'clothes');
  const generatedDir = path.join(STORE_DIR, 'generated', character);
  if (!fs.existsSync(charactersDir)) return json(res, 404, { error: `character not found: ${character}` });
  const characterImage = findCharacterImage(charactersDir, character);
  if (!characterImage) return json(res, 404, { error: `character image not found: ${character}` });

  const selectedVariant = dressVariant ?? dress;
  if (selectedVariant !== dress && !clothingVariantIds(dress).includes(selectedVariant)) {
    return json(res, 400, { error: 'dressVariant must belong to the selected outfit' });
  }
  const dressFile = fs.readdirSync(clothesDir).find((f) => isImage(f) && path.basename(f, path.extname(f)) === selectedVariant);
  if (!dressFile) return json(res, 404, { error: `dress not found: ${dress}` });

  const versions = generatedFilesForOutfit(generatedDir, dress);
  const preferredFile = readGeneratedPreferences()[character]?.[dress];
  const existing = !force
    ? versions.find((version) => version.file === preferredFile) ?? versions[0] ?? null
    : null;
  if (existing) {
    return json(res, 200, {
      status: 'existing',
      file: existing.file,
      url: storeUrl(['generated', character, existing.file], path.join(generatedDir, existing.file)),
      createdAt: existing.createdAt,
    });
  }

  const actualSeed = seed ?? getDefaultSeed();
  fs.mkdirSync(generatedDir, { recursive: true });
  const generatorJob = {
    characterFile: characterImage.filePath,
    dressFile: path.join(clothesDir, dressFile),
    outDir: generatedDir,
    characterId: character,
    dressId: dress,
    outputStem: `${selectedVariant}__${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`,
    prompt: actualPrompt,
    seed: actualSeed ?? undefined,
    force,
    disableLora,
  };
  const { job: queuedJob, duplicate } = generationQueue.enqueue({
    character,
    dress,
    variantId: selectedVariant,
    selectedVariant,
    force: Boolean(force),
    seed: actualSeed,
    disableLora: Boolean(disableLora),
    actualPrompt,
    actualCharacterPrompt,
    actualDressPrompt,
    generatedDir,
    generatorJob,
  });
  if (duplicate) {
    return json(res, 200, { status: 'duplicate', job: queuedJob });
  }
  return json(res, 202, { status: 'queued', job: queuedJob });
}

function unavailableError(message) {
  const error = new Error(message);
  error.code = 'comfy_unavailable';
  return error;
}

async function executeGenerationJob(job, report) {
  if (!isMockGenerator()) {
    const launcher = launcherConfig();
    const ready = await checkComfyuiHttp(comfyuiTarget().base);
    if (!ready) {
      // AUTO_START=1 のときだけ、ComfyUI が止まっていれば起動してから生成する。
      // それ以外は消さずにキューを止める（画面から起動して再開する）。
      if (launcher.enabled && (launcher.autoStart || isEnsureInProgress())) {
        const ensured = await ensureAndWait();
        if (ensured.phase !== 'ready' && ensured.phase !== 'already_running') {
          throw unavailableError(`ComfyUI を起動できませんでした: ${ensured.message}`);
        }
      } else if (isEnsureInProgress()) {
        throw unavailableError('ComfyUI 起動中です。起動が終わってから再開してください');
      } else {
        throw unavailableError('ComfyUI が応答していません');
      }
    }
  }

  const run = async () => {
    const submitted = await submitImage(job.generatorJob);
    report({ promptId: submitted.promptId });
    return collectImage(job.generatorJob, submitted);
  };
  // エンジン起動（start_comfy）では借りない。モデルの読み込みと生成の直前だけ借りる。
  const result = isMockGenerator() ? await run() : await gpuLease.withLease(run);
  noteGenerationFinished();
  return finalizeGeneratedJob(job, result);
}

function finalizeGeneratedJob(job, result) {
  const { character, dress, selectedVariant, actualPrompt, actualCharacterPrompt, actualDressPrompt } = job;
  const generatedMetadata = readGeneratedMetadata();
  generatedMetadata[character] ??= {};
  generatedMetadata[character][selectedVariant] ??= {};
  generatedMetadata[character][selectedVariant][result.file] = {
    prompt: actualPrompt,
    characterPrompt: actualCharacterPrompt,
    dressPrompt: actualDressPrompt,
    seed: job.seed,
    disableLora: job.disableLora ?? false,
  };
  writeGeneratedMetadata(generatedMetadata);

  const promptSettings = readPromptSettings();
  promptSettings.clothes[dress] ??= { source: 'shared' };
  promptSettings.clothes[dress].lastPrompt = actualDressPrompt;
  promptSettings.characters[character] ??= { source: 'shared' };
  promptSettings.characters[character].lastPrompt = actualCharacterPrompt;
  writePromptSettings(promptSettings);

  const filePath = path.join(job.generatedDir, result.file);
  const createdAt = fs.statSync(filePath).mtime.toISOString();
  thumbnails.prefetch(filePath);
  return {
    status: 'generated',
    mock: Boolean(result.mock),
    promptId: result.promptId || job.promptId || null,
    file: result.file,
    url: storeUrl(['generated', character, result.file], filePath),
    createdAt,
  };
}

// One read per folder. Callers that test many ids share the list instead of
// rescanning the folder once per id.
function readCatalogIds(dir) {
  const ids = [];
  for (const entry of readEntries(dir) ?? []) {
    if (isImage(entry.name) && isReportableFile(dir, entry)) {
      ids.push(path.basename(entry.name, path.extname(entry.name)));
    }
  }
  return ids;
}

function identifierSet(dir, includeDirectories = false) {
  const ids = new Set();
  for (const entry of readEntries(dir) ?? []) {
    if (entry.isDirectory()) {
      if (includeDirectories) ids.add(entry.name.toLowerCase());
      continue;
    }
    if (isImage(entry.name) && isReportableFile(dir, entry)) {
      ids.add(path.basename(entry.name, path.extname(entry.name)).toLowerCase());
    }
  }
  return ids;
}

function identifierExists(dir, id, includeDirectories = false) {
  return identifierSet(dir, includeDirectories).has(id.toLowerCase());
}

function nextCatalogId(type) {
  const isCharacter = type === 'character';
  const ids = identifierSet(path.join(STORE_DIR, isCharacter ? 'characters' : 'clothes'), isCharacter);
  const prefix = isCharacter ? 'chara' : 'd';
  let number = 1;
  while (ids.has(`${prefix}${number}`)) number += 1;
  return `${prefix}${number}`;
}

function catalogImageFiles(dir, includeDirectories) {
  const files = [];
  for (const entry of readEntries(dir) ?? []) {
    if (entry.isDirectory()) {
      if (!includeDirectories) continue;
      const inner = path.join(dir, entry.name);
      for (const child of readEntries(inner) ?? []) {
        if (isImage(child.name) && isReportableFile(inner, child)) {
          files.push(path.join(inner, child.name));
        }
      }
      continue;
    }
    if (isImage(entry.name) && isReportableFile(dir, entry)) {
      files.push(path.join(dir, entry.name));
    }
  }
  return files;
}

function catalogItemIdFromImage(dir, filePath) {
  const relative = path.relative(dir, filePath);
  const [first] = relative.split(path.sep);
  return path.basename(first, path.extname(first));
}

function findDuplicateImage(dir, includeDirectories, data) {
  const digest = createHash('sha256').update(data).digest('hex');
  for (const filePath of catalogImageFiles(dir, includeDirectories)) {
    if (createHash('sha256').update(fs.readFileSync(filePath)).digest('hex') === digest) {
      return catalogItemIdFromImage(dir, filePath);
    }
  }
  return null;
}

function handleUpload(res, body) {
  const { type, image, alias: requestedAlias } = body ?? {};
  if (!['character', 'clothes'].includes(type)) {
    return json(res, 400, { error: 'type must be character or clothes' });
  }
  const dirName = type === 'character' ? 'characters' : 'clothes';
  const targetDir = path.join(STORE_DIR, dirName);
  const id = body?.id === undefined ? nextCatalogId(type) : body.id;
  if (typeof id !== 'string' || !SAFE_ID.test(id)) {
    return json(res, 400, { error: 'ID must use only letters, numbers, underscores, and hyphens' });
  }
  if (requestedAlias !== undefined
    && (typeof requestedAlias !== 'string' || requestedAlias.length > 100)) {
    return json(res, 400, { error: 'alias must be a string of 100 characters or fewer' });
  }
  if (typeof image !== 'string') {
    return json(res, 400, { error: 'image data is required' });
  }

  const match = image.match(/^data:(image\/(?:png|jpeg|webp|gif|heic|heif));base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) return json(res, 400, { error: 'Only PNG, JPEG, WebP, GIF, HEIC, and HEIF images are supported' });

  const [, mimeType, encoded] = match;
  const data = Buffer.from(encoded, 'base64');
  if (!data.length || data.length > MAX_IMAGE_BYTES) {
    return json(res, 413, { error: 'Image must be 8 MB or smaller' });
  }
  const fileType = UPLOAD_TYPES.get(mimeType);
  if (!fileType.matches(data)) return json(res, 400, { error: 'Image content does not match its file type' });

  const duplicateId = findDuplicateImage(targetDir, type === 'character', data);
  if (duplicateId) {
    return json(res, 409, { error: `同じ画像がすでに登録されています: ${duplicateId}` });
  }

  if (identifierExists(targetDir, id, type === 'character')) {
    return json(res, 409, { error: `ID already exists: ${id}` });
  }

  fs.mkdirSync(targetDir, { recursive: true });
  const file = `${id}.${fileType.ext}`;
  try {
    fs.writeFileSync(path.join(targetDir, file), data, { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') return json(res, 409, { error: `ID already exists: ${id}` });
    throw error;
  }
  invalidateCatalogCache();
  thumbnails.prefetch(path.join(targetDir, file));
  if (requestedAlias?.trim()) {
    try {
      const metadata = readCatalogMetadata();
      metadata[dirName][id] = { ...metadata[dirName][id], alias: requestedAlias.trim(), group: '' };
      writeCatalogMetadata(metadata);
    } catch (error) {
      fs.unlinkSync(path.join(targetDir, file));
      throw error;
    }
  }
  return json(res, 201, { id, url: storeUrl([dirName, file], path.join(targetDir, file)) });
}

function handleCatalogItem(res, body) {
  const { type, id, alias, group } = body ?? {};
  if (!['character', 'clothes'].includes(type)) {
    return json(res, 400, { error: 'type must be character or clothes' });
  }
  if (!isCatalogItemId(id)) {
    return json(res, 400, { error: 'Invalid catalog ID' });
  }
  if (typeof alias !== 'string' || alias.length > 100
    || typeof group !== 'string' || group.length > 100) {
    return json(res, 400, { error: 'alias and group must be strings of 100 characters or fewer' });
  }

  const dirName = type === 'character' ? 'characters' : 'clothes';
  if (!identifierExists(path.join(STORE_DIR, dirName), id, type === 'character')) {
    return json(res, 404, { error: `Catalog item not found: ${id}` });
  }
  const metadata = readCatalogMetadata();
  metadata[dirName][id] = { ...metadata[dirName][id], alias: alias.trim(), group: group.trim() };
  const groupsKey = type === 'character' ? 'characterGroups' : 'clothesGroups';
  if (group.trim() && !metadata[groupsKey].includes(group.trim())) {
    metadata[groupsKey].push(group.trim());
  }
  writeCatalogMetadata(metadata);
  return json(res, 200, { id, alias: alias.trim(), group: group.trim() });
}

function handleCatalogItems(res, body) {
  const { type, items, group } = body ?? {};
  if (!['character', 'clothes'].includes(type)) {
    return json(res, 400, { error: 'type must be character or clothes' });
  }
  if (!Array.isArray(items) || !items.length || items.length > 500
    || items.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) {
    return json(res, 400, { error: 'items must be a non-empty array of at most 500 catalog items' });
  }
  if (items.some((item) => !isCatalogItemId(item.id))) {
    return json(res, 400, { error: 'Catalog item IDs must be filenames without path separators and at most 255 characters' });
  }
  if (items.some((item) => typeof item.alias !== 'string' || item.alias.length > 100)) {
    return json(res, 400, { error: 'Each catalog item alias must be a string of 100 characters or fewer' });
  }
  if (new Set(items.map((item) => item.id)).size !== items.length) {
    return json(res, 400, { error: 'Catalog item IDs must be unique' });
  }
  if (typeof group !== 'string' || group.length > 100) {
    return json(res, 400, { error: 'group must be a string of 100 characters or fewer' });
  }

  const dirName = type === 'character' ? 'characters' : 'clothes';
  const existing = identifierSet(path.join(STORE_DIR, dirName), type === 'character');
  if (items.some((item) => !existing.has(item.id.toLowerCase()))) {
    return json(res, 404, { error: 'One or more catalog items were not found' });
  }

  const metadata = readCatalogMetadata();
  const groupsKey = type === 'character' ? 'characterGroups' : 'clothesGroups';
  const normalizedGroup = group.trim();
  let movedItems = 0;
  for (const { id, alias } of items) {
    const previousGroup = metadata[dirName][id]?.group || '';
    if (previousGroup !== normalizedGroup) movedItems += 1;
    metadata[dirName][id] = { ...metadata[dirName][id], alias: alias.trim(), group: normalizedGroup };
  }
  if (normalizedGroup && !metadata[groupsKey].includes(normalizedGroup)) {
    metadata[groupsKey].push(normalizedGroup);
  }
  writeCatalogMetadata(metadata);
  return json(res, 200, { movedItems, ids: items.map((item) => item.id) });
}

function handleClothingVariants(res, body) {
  const { ids, outfitId } = body ?? {};
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 500
    || ids.some((id) => !isCatalogItemId(id)) || new Set(ids).size !== ids.length
    || !(outfitId === null || isCatalogItemId(outfitId))) {
    return json(res, 400, { error: 'ids must contain unique clothing IDs and outfitId must be a clothing ID or null' });
  }
  if (outfitId !== null && ids.length < 2) {
    return json(res, 400, { error: 'At least two clothing IDs are required to create variants' });
  }
  const metadata = readCatalogMetadata();
  const existingIds = readCatalogIds(CLOTHES_DIR);
  const existingLower = new Set(existingIds.map((name) => name.toLowerCase()));
  if (ids.some((id) => !existingLower.has(id.toLowerCase()))) {
    return json(res, 404, { error: 'One or more clothing images were not found' });
  }

  const selectedGroups = new Set(ids.map((id) => metadata.clothes[id]?.variantOf || id));
  const affectedIds = existingIds.filter((id) => selectedGroups.has(metadata.clothes[id]?.variantOf || id));
  if (outfitId !== null && !ids.includes(outfitId)) {
    return json(res, 400, { error: 'outfitId must be one of the selected clothing IDs' });
  }
  const normalizedOutfitId = outfitId === null ? null : outfitId;
  const outfitGroup = normalizedOutfitId ? metadata.clothes[normalizedOutfitId]?.group || '' : '';
  for (const id of affectedIds) {
    const item = metadata.clothes[id] ?? { alias: id.slice(0, 100), group: '' };
    if (normalizedOutfitId) {
      item.group = outfitGroup;
      if (id !== normalizedOutfitId) item.variantOf = normalizedOutfitId;
      else delete item.variantOf;
    } else {
      delete item.variantOf;
    }
    metadata.clothes[id] = item;
  }
  writeCatalogMetadata(metadata);
  return json(res, 200, { ids: affectedIds, outfitId: normalizedOutfitId });
}

function handleCatalogGroup(res, body) {
  const { type, group } = body ?? {};
  if (!['character', 'clothes'].includes(type)) {
    return json(res, 400, { error: 'type must be character or clothes' });
  }
  if (typeof group !== 'string' || !group.trim() || group.trim().length > 100) {
    return json(res, 400, { error: 'group must be a non-empty string of 100 characters or fewer' });
  }
  const groupsKey = type === 'character' ? 'characterGroups' : 'clothesGroups';
  const normalizedGroup = group.trim();
  const metadata = readCatalogMetadata();
  if (metadata[groupsKey].some((existing) => existing.toLocaleLowerCase() === normalizedGroup.toLocaleLowerCase())) {
    return json(res, 409, { error: `Folder already exists: ${normalizedGroup}` });
  }
  metadata[groupsKey].push(normalizedGroup);
  writeCatalogMetadata(metadata);
  return json(res, 201, { group: normalizedGroup });
}

function handleRenameCatalogGroup(res, body) {
  const { type, group, newGroup } = body ?? {};
  if (!['character', 'clothes'].includes(type)) {
    return json(res, 400, { error: 'type must be character or clothes' });
  }
  if (typeof group !== 'string' || !group.trim() || group.trim().length > 100
    || typeof newGroup !== 'string' || !newGroup.trim() || newGroup.trim().length > 100) {
    return json(res, 400, { error: 'group and newGroup must be non-empty strings of 100 characters or fewer' });
  }
  const groupsKey = type === 'character' ? 'characterGroups' : 'clothesGroups';
  const itemsKey = type === 'character' ? 'characters' : 'clothes';
  const oldName = group.trim();
  const normalizedName = newGroup.trim();
  const metadata = readCatalogMetadata();
  const existingName = metadata[groupsKey].find((existing) => existing === oldName);
  if (!existingName) return json(res, 404, { error: `Folder not found: ${oldName}` });
  if (metadata[groupsKey].some((existing) => existing !== existingName
    && existing.toLocaleLowerCase() === normalizedName.toLocaleLowerCase())) {
    return json(res, 409, { error: `Folder already exists: ${normalizedName}` });
  }

  metadata[groupsKey] = metadata[groupsKey].map((existing) => (
    existing === existingName ? normalizedName : existing
  ));
  for (const item of Object.values(metadata[itemsKey])) {
    if (item.group === existingName) item.group = normalizedName;
  }
  writeCatalogMetadata(metadata);
  return json(res, 200, { type, group: existingName, newGroup: normalizedName });
}

function handleDeleteCatalogGroup(res, body) {
  const { type, group } = body ?? {};
  if (!['character', 'clothes'].includes(type)) {
    return json(res, 400, { error: 'type must be character or clothes' });
  }
  if (typeof group !== 'string' || !group.trim() || group.trim().length > 100) {
    return json(res, 400, { error: 'group must be a non-empty string of 100 characters or fewer' });
  }
  const groupsKey = type === 'character' ? 'characterGroups' : 'clothesGroups';
  const itemsKey = type === 'character' ? 'characters' : 'clothes';
  const normalizedGroup = group.trim();
  const metadata = readCatalogMetadata();
  const storedGroup = metadata[groupsKey].find((existing) => existing === normalizedGroup);
  if (!storedGroup) return json(res, 404, { error: `Folder not found: ${normalizedGroup}` });

  let movedItems = 0;
  for (const item of Object.values(metadata[itemsKey])) {
    if (item.group === storedGroup) {
      item.group = '';
      movedItems += 1;
    }
  }
  metadata[groupsKey] = metadata[groupsKey].filter((existing) => existing !== storedGroup);
  writeCatalogMetadata(metadata);
  return json(res, 200, { group: storedGroup, movedItems });
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function requestOf() {
  return requestContext.getStore()?.req;
}

function send(res, code, headers, body) {
  if (body && !headers['Content-Length']) headers['Content-Length'] = body.length;
  res.writeHead(code, headers);
  res.end(body);
}

function json(res, code, obj, extraHeaders = {}) {
  const req = requestOf();
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  const mime = 'application/json; charset=utf-8';
  const compress = shouldCompress({
    mime,
    length: raw.length,
    acceptEncoding: req?.headers['accept-encoding'],
    range: req?.headers.range,
  });
  const body = compress ? gzipBuffer(raw) : raw;
  const headers = {
    'Content-Type': mime,
    Vary: 'Accept-Encoding',
    ...extraHeaders,
  };
  if (compress) headers['Content-Encoding'] = 'gzip';
  send(res, code, headers, body);
}

function sendCatalog(res) {
  const req = requestOf();
  const fingerprint = catalogFingerprint();
  // カタログは 304 を stringify なしで返すため、gzip 受理時はサイズに関わらず同じ ETag を使う
  const encoding = negotiateEncoding(req?.headers['accept-encoding'] || '');
  const etag = fingerprintEtag(fingerprint, encoding);
  const baseHeaders = {
    'Cache-Control': 'no-cache',
    ETag: etag,
    Vary: 'Accept-Encoding',
  };
  if (isNotModified(req?.headers || {}, { etag })) {
    res.writeHead(304, baseHeaders);
    res.end();
    return;
  }
  const raw = Buffer.from(JSON.stringify(scanCatalog()), 'utf8');
  const body = encoding === 'gzip' ? gzipBuffer(raw) : raw;
  const headers = {
    ...baseHeaders,
    'Content-Type': 'application/json; charset=utf-8',
  };
  if (encoding === 'gzip') headers['Content-Encoding'] = 'gzip';
  send(res, 200, headers, body);
}

function publicAssetVersions() {
  const versions = {};
  for (const assetPath of PUBLIC_ASSET_PATHS) {
    try {
      versions[assetPath] = assetVersionFromStat(fs.statSync(path.join(PUBLIC_DIR, assetPath.slice(1))));
    } catch {
      // 欠けていても HTML はそのまま出す
    }
  }
  return versions;
}

function serveIndex(res) {
  const req = requestOf();
  const indexPath = path.join(PUBLIC_DIR, 'index.html');
  let stat;
  try {
    stat = fs.statSync(indexPath);
    if (!stat.isFile()) throw new Error('not found');
  } catch {
    return json(res, 404, { error: 'not found' });
  }
  const versions = publicAssetVersions();
  const html = applyAssetVersions(fs.readFileSync(indexPath, 'utf8'), versions);
  const raw = Buffer.from(html, 'utf8');
  let latestMs = stat.mtimeMs;
  for (const assetPath of PUBLIC_ASSET_PATHS) {
    try {
      latestMs = Math.max(latestMs, fs.statSync(path.join(PUBLIC_DIR, assetPath.slice(1))).mtimeMs);
    } catch {
      // ないファイルは無視
    }
  }
  const latest = new Date(latestMs);
  const compress = shouldCompress({
    mime: MIME['.html'],
    length: raw.length,
    acceptEncoding: req?.headers['accept-encoding'],
    range: req?.headers.range,
  });
  const encoding = compress ? 'gzip' : null;
  const etag = fingerprintEtag(`index:${stat.mtimeMs}:${stat.size}:${JSON.stringify(versions)}:${raw.length}`, encoding);
  const headers = {
    'Content-Type': MIME['.html'],
    'Cache-Control': staticCacheControl({ kind: 'html' }),
    ETag: etag,
    'Last-Modified': latest.toUTCString(),
    Vary: 'Accept-Encoding',
  };
  if (isNotModified(req?.headers || {}, { etag, mtime: latest })) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const cacheKey = gzipCache.key(indexPath, latestMs, raw.length);
  let body = raw;
  if (compress) {
    body = gzipCache.get(cacheKey) || gzipCache.set(cacheKey, gzipBuffer(raw));
    headers['Content-Encoding'] = 'gzip';
  }
  send(res, 200, headers, body);
}

function serveFile(res, baseDir, urlPath) {
  const req = requestOf();
  const target = path.resolve(baseDir, '.' + urlPath);
  if (!target.startsWith(path.resolve(baseDir))) return json(res, 403, { error: 'forbidden' });
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    return json(res, 404, { error: 'not found' });
  }
  if (!stat.isFile()) return json(res, 404, { error: 'not found' });

  const mime = MIME[path.extname(target).toLowerCase()] ?? 'application/octet-stream';
  const kind = assetKindFromMime(mime);
  const isPublicAsset = kind === 'js' || kind === 'css' || kind === 'html';
  // /store/ の画像: ?v= が今のファイルと一致すれば JS/CSS と同じ長期キャッシュ。そうでなければ max-age は付けない
  const isStoreFile = baseDir === STORE_DIR;
  const compress = shouldCompress({
    mime,
    length: stat.size,
    acceptEncoding: req?.headers['accept-encoding'],
    range: req?.headers.range,
  });
  const encoding = compress ? 'gzip' : null;
  const headers = { 'Content-Type': mime };
  if (isPublicAsset || isStoreFile) {
    headers.ETag = fileEtag(stat, encoding);
    headers['Last-Modified'] = stat.mtime.toUTCString();
  }
  if (isPublicAsset || isStoreFile) {
    const requested = requestAssetVersion(req ? new URL(req.url, 'http://localhost') : '');
    const current = assetVersionFromStat(stat);
    const versioned = requested != null && requested === current;
    if (isPublicAsset) {
      headers.Vary = 'Accept-Encoding';
      const cacheControl = staticCacheControl({ kind, versioned });
      if (cacheControl) headers['Cache-Control'] = cacheControl;
    } else {
      const cacheControl = staticCacheControl({ kind: 'image', versioned });
      if (cacheControl) headers['Cache-Control'] = cacheControl;
    }
  }
  if ((isPublicAsset || isStoreFile)
    && isNotModified(req?.headers || {}, { etag: headers.ETag, mtime: stat.mtime })) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  if (compress) {
    const cacheKey = gzipCache.key(target, stat.mtimeMs, stat.size);
    const body = gzipCache.get(cacheKey) || gzipCache.set(cacheKey, gzipBuffer(fs.readFileSync(target)));
    headers['Content-Encoding'] = 'gzip';
    send(res, 200, headers, body);
    return;
  }

  const rangeHeader = req?.headers.range;
  const range = (!encoding && rangeHeader)
    ? parseBytesRange(rangeHeader, stat.size)
    : null;
  const allowRange = range && range.start != null
    && rangeIsFresh(req?.headers['if-range'], { etag: headers.ETag, mtime: stat.mtime });
  if (range?.unsatisfiable) {
    headers['Content-Range'] = `bytes */${stat.size}`;
    res.writeHead(416, headers);
    res.end();
    return;
  }
  if (allowRange) {
    const length = range.end - range.start + 1;
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${stat.size}`;
    headers['Accept-Ranges'] = 'bytes';
    headers['Content-Length'] = length;
    res.writeHead(206, headers);
    fs.createReadStream(target, { start: range.start, end: range.end }).pipe(res);
    return;
  }

  if (isPublicAsset || isStoreFile) {
    headers['Accept-Ranges'] = 'bytes';
    headers['Content-Length'] = stat.size;
  }
  res.writeHead(200, headers);
  fs.createReadStream(target).pipe(res);
}


async function serveThumbnail(res, urlPath, variant = 'thumb') {
  const result = await thumbnails.serve(urlPath, variant);
  if (result.error === 'forbidden') return json(res, 403, { error: 'forbidden' });
  if (result.error) return json(res, 404, { error: 'not found' });
  const req = requestOf();
  let stat;
  try {
    stat = fs.statSync(result.file);
  } catch {
    return json(res, 404, { error: 'not found' });
  }
  // 返すファイル（成功時は WebP、失敗時は元画像）で ETag を付ける。
  // 長期キャッシュの ?v= 判定は、カタログが付ける元画像のバージョンで行う（WebP の mtime ではない）。
  const headers = {
    'Content-Type': result.mime,
    ETag: fileEtag(stat),
    'Last-Modified': stat.mtime.toUTCString(),
  };
  if (result.fallback) {
    headers['Cache-Control'] = 'no-store';
  } else {
    const requested = requestAssetVersion(req ? new URL(req.url, 'http://localhost') : '');
    const current = (result.sourceMtimeMs != null && result.sourceSize != null)
      ? assetVersionFromStat({ mtimeMs: result.sourceMtimeMs, size: result.sourceSize })
      : null;
    const cacheControl = staticCacheControl({
      kind: 'image',
      versioned: requested != null && current != null && requested === current,
    });
    if (cacheControl) headers['Cache-Control'] = cacheControl;
  }
  if (isNotModified(req?.headers || {}, { etag: headers.ETag, mtime: stat.mtime })) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  headers['Content-Length'] = stat.size;
  res.writeHead(200, headers);
  fs.createReadStream(result.file).pipe(res);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (c) => {
      if (failed) return;
      size += c.length;
      if (size > MAX_REQUEST_BYTES) {
        failed = true;
        const error = new Error('request body too large');
        error.statusCode = 413;
        reject(error);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (failed) return;
      try {
        resolve(size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  await requestContext.run({ req, res }, async () => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);

  try {
    if (pathname === '/api/catalog' && req.method === 'GET') {
      return sendCatalog(res);
    }
    if (pathname === '/api/catalog-item' && req.method === 'PUT') {
      return handleCatalogItem(res, await readBody(req));
    }
    if (pathname === '/api/catalog-items' && req.method === 'PUT') {
      return handleCatalogItems(res, await readBody(req));
    }
    if (pathname === '/api/clothing-variants' && req.method === 'PUT') {
      return handleClothingVariants(res, await readBody(req));
    }
    if (pathname === '/api/catalog-group' && req.method === 'POST') {
      return handleCatalogGroup(res, await readBody(req));
    }
    if (pathname === '/api/catalog-group' && req.method === 'PUT') {
      return handleRenameCatalogGroup(res, await readBody(req));
    }
    if (pathname === '/api/catalog-group' && req.method === 'DELETE') {
      return handleDeleteCatalogGroup(res, await readBody(req));
    }
    if (pathname === '/api/config' && req.method === 'GET') {
      return json(res, 200, {
        prompt: getDefaultPrompt(),
        seed: getDefaultSeed(),
        videoPrompt: getDefaultVideoPrompt(),
        videoPromptParts: getDefaultVideoPromptParts(),
        videoSeconds: getDefaultVideoSeconds(),
      });
    }
    if (pathname === '/api/server-status' && req.method === 'GET') {
      const ensure = ensureStatus();
      const serverStatus = await checkServerStatus();
      // スリープまでの推定（ComfyUI が応答しているときだけ。この確認のときだけ ComfyUI の /queue と /history を見る）
      // PC が起動しているときは、SSH で実際のアイドル時間と keep_awake の保持状態も取る。
      // 取れないときは estimateSleep の推定にフォールバックする。
      const [sleepEstimate, pcSleep] = await Promise.all([
        estimateSleep(comfyuiTarget().base, {
          ...serverStatus,
          readyAt: ensure.phase === 'ready' && ensure.finishedAt ? Date.parse(ensure.finishedAt) : 0,
        }),
        serverStatus.server && !serverStatus.mock ? readPcSleep() : Promise.resolve(null),
      ]);
      return json(res, 200, {
        ...serverStatus,
        generationJobs: generationQueue.snapshot(),
        sleepEstimate,
        pcSleep,
        // ComfyUI のオンデマンド起動（COMFYUI_START_TASK）が使えるか、起動処理中か
        startAvailable: ensure.enabled,
        autoStart: ensure.autoStart,
        starting: ensure.inProgress,
        ensure,
      });
    }
    if (pathname === '/api/generation-jobs' && req.method === 'GET') {
      return json(res, 200, generationQueue.snapshot());
    }
    if (pathname === '/api/generation-queue/clear' && req.method === 'POST') {
      await readBody(req).catch(() => ({}));
      const removed = generationQueue.clearPending();
      return json(res, 200, { removed, ...generationQueue.snapshot() });
    }
    if (pathname === '/api/generation-queue/resume' && req.method === 'POST') {
      await readBody(req).catch(() => ({}));
      const resumed = generationQueue.resume();
      return json(res, 200, { resumed, ...generationQueue.snapshot() });
    }
    if (pathname === '/api/comfyui/ensure' && req.method === 'GET') {
      return json(res, 200, ensureStatus());
    }
    if (pathname === '/api/comfyui/ensure' && req.method === 'POST') {
      const body = await readBody(req);
      // 受け付けるのは VRAM ガードを無視する force だけ。タスク名やコマンドは受け取らない
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some((key) => key !== 'force')
        || (body.force !== undefined && typeof body.force !== 'boolean')) {
        return json(res, 400, { error: 'body は {"force": boolean} だけ指定できます' });
      }
      return json(res, 202, startEnsure({ force: body.force === true, explicit: true }));
    }
    if (pathname === '/api/wake' && req.method === 'POST') {
      return json(res, 200, await sendWakeOnLan());
    }
    if (pathname === '/api/pc-sleep' && req.method === 'GET') {
      return json(res, 200, await readPcSleep());
    }
    if (pathname === '/api/pc-sleep/extend' && req.method === 'POST') {
      const body = await readBody(req);
      // 受け付けるのは minutes だけ。タスク名やスクリプトパスは環境変数の固定値だけを使う
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some((key) => key !== 'minutes')
        || !Number.isInteger(body.minutes)) {
        return json(res, 400, { error: 'body は {"minutes": 整数} だけ指定できます' });
      }
      return json(res, 200, await extendPcSleep(body.minutes));
    }
    if (pathname === '/api/prompt-settings' && req.method === 'GET') {
      return json(res, 200, readPromptSettings());
    }
    if (pathname === '/api/prompt-settings' && req.method === 'PUT') {
      return json(res, 200, writePromptSettings(await readBody(req)));
    }
    if (pathname === '/api/generate' && req.method === 'POST') {
      return await handleGenerate(res, await readBody(req));
    }
    if (pathname === '/api/animate' && req.method === 'POST') {
      return await handleAnimate(res, await readBody(req));
    }
    if (pathname === '/api/animate-jobs' && req.method === 'GET') {
      return json(res, 200, videoSnapshot());
    }
    if (pathname === '/api/videos' && req.method === 'GET') {
      const character = url.searchParams.get('character') || '';
      const file = url.searchParams.get('file') || '';
      if (!SAFE_ID.test(character)) return json(res, 400, { error: 'invalid character' });
      // file can be a generated filename (not just SAFE_ID because of dots/timestamps)
      if (!file || file.includes('/') || file.includes('\\') || file.includes('..')) {
        return json(res, 400, { error: 'invalid file' });
      }
      return json(res, 200, { character, file, videos: listVideosFor(character, file) });
    }
    if (pathname === '/api/videos-summary' && req.method === 'GET') {
      const character = url.searchParams.get('character') || '';
      if (!SAFE_ID.test(character)) return json(res, 400, { error: 'invalid character' });
      const meta = readVideoMeta(character);
      const byFile = {};
      for (const [file, items] of Object.entries(meta)) {
        const count = (items || []).filter((v) => fs.existsSync(path.join(VIDEOS_DIR, character, v.file))).length;
        if (count) byFile[file] = count;
      }
      return json(res, 200, { character, byFile });
    }
    if (pathname === '/api/generated-selection' && req.method === 'PUT') {
      return handleGeneratedSelection(res, await readBody(req));
    }
    if (pathname === '/api/video-selection' && req.method === 'PUT') {
      return handleVideoSelection(res, await readBody(req));
    }
    if (pathname === '/api/generated-settings' && req.method === 'GET') {
      return handleGetGeneratedSettings(res, url.searchParams);
    }
    if (pathname === '/api/generated-image' && req.method === 'DELETE') {
      return handleDeleteGeneratedImage(res, await readBody(req));
    }
    if (pathname === '/api/upload' && req.method === 'POST') {
      return handleUpload(res, await readBody(req));
    }
    if (pathname.startsWith('/thumb/')) {
      return await serveThumbnail(res, pathname.slice('/thumb/'.length));
    }
    if (pathname.startsWith('/display/')) {
      return await serveThumbnail(res, pathname.slice('/display/'.length), 'display');
    }
    if (pathname.startsWith('/store/')) {
      return serveFile(res, STORE_DIR, pathname.slice('/store'.length));
    }
    if (pathname === '/' || pathname === '/index.html') {
      return serveIndex(res);
    }
    return serveFile(res, PUBLIC_DIR, pathname);
  } catch (e) {
    return json(res, e.statusCode ?? 500, { error: e.message });
  }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`kisekae3 server: http://localhost:${PORT}`);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) {
        console.log(`kisekae3 network: http://${address.address}:${PORT}`);
      }
    }
  }
});

function shutdown() {
  if (shutdown.started) return;
  shutdown.started = true;
  Promise.resolve(gpuLease.dispose()).finally(() => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
