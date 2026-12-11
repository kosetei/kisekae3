// PC のスリープ状態の取得と延長（#12）。
//
// 取得は SSH で PC の comfy-sleep.ps1 -Status を実行する。延長は
// comfy-sleep.ps1 -ExtendMinutes N が要求ファイルを書いて keep_awake タスクを /Run する。
// SetThreadExecutionState はセッション依存なので、SSH (session 0) から直接は呼ばない。
//
// ガード:
// - 対象ホストは COMFYUI_URL のホストだけ。ユーザー・タスク名・スクリプトパスは環境変数の固定値だけを使う。
// - スクリプトパスはドライブ文字 + 英数字と _ . / - だけに限定する（スペースや cmd のメタ文字を拒否）。
// - 取得結果は短時間キャッシュする（状態確認のたびに SSH を起動しない）。
import http from 'node:http';
import https from 'node:https';
import { comfyuiTarget, isMockGenerator } from './generator.js';
import { runSsh } from './comfyui-launcher.js';

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SAFE_HOST = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
const SAFE_SCRIPT = /^[A-Za-z]:\/[A-Za-z0-9_./-]+$/;
const DEFAULT_TIMEOUT_MS = 6000;
const DEFAULT_CACHE_MS = 5000;
const DEFAULT_MAX_EXTEND_MINUTES = 1440;

function positiveInt(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function lastLine(result) {
  return (result.stderr || result.stdout || '').trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || `exit ${result.code}`;
}

export function pcPowerConfig() {
  const { host } = comfyuiTarget();
  const user = (process.env.COMFYUI_SSH_USER || '').trim();
  const task = (process.env.COMFYUI_KEEP_AWAKE_TASK || 'keep_awake').trim();
  const script = (process.env.PC_SLEEP_SCRIPT || `C:/Users/${user}/comfy-control/comfy-sleep.ps1`).trim();
  let configError = null;
  if (!user || !SAFE_NAME.test(user)) configError = 'COMFYUI_SSH_USER が未設定か、使えない文字が含まれています';
  else if (!SAFE_HOST.test(host)) configError = `COMFYUI_URL のホスト名 ${host} はスリープ制御の対象にできません`;
  else if (!SAFE_SCRIPT.test(script)) configError = 'PC_SLEEP_SCRIPT のパスが使えません（例: C:/Users/tatei/comfy-control/comfy-sleep.ps1）';
  else if (!SAFE_NAME.test(task)) configError = 'COMFYUI_KEEP_AWAKE_TASK に使えない文字が含まれています';
  return {
    enabled: !configError && !isMockGenerator(),
    configError,
    user,
    host,
    task,
    script,
    sshBin: process.env.COMFYUI_SSH_BIN || 'ssh',
    leaseUrl: (process.env.GPU_LEASE_URL || 'http://192.168.10.119:8091').replace(/\/+$/, ''),
    leaseTimeoutMs: positiveInt('PC_SLEEP_LEASE_TIMEOUT_MS', 3000),
    timeoutMs: positiveInt('PC_SLEEP_SSH_TIMEOUT_MS', DEFAULT_TIMEOUT_MS),
    cacheMs: positiveInt('PC_SLEEP_CACHE_MS', DEFAULT_CACHE_MS),
    maxExtendMinutes: Math.min(DEFAULT_MAX_EXTEND_MINUTES, positiveInt('PC_SLEEP_MAX_EXTEND_MINUTES', DEFAULT_MAX_EXTEND_MINUTES)),
  };
}

function parseJsonOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map((line) => line.replace(/^\uFEFF/, '').trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    try {
      return JSON.parse(lines[i]);
    } catch {}
  }
  return null;
}

function epochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e11 ? value : value * 1000;
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isoFromMs(ms) {
  return ms == null ? null : new Date(ms).toISOString();
}

function leaseOwnerLabel(lease) {
  const holder = String(lease?.holder || '').trim();
  const kind = String(lease?.kind || '').trim();
  if (kind === 'comfy') return holder ? `ComfyUI（${holder}）` : 'ComfyUI';
  if (kind === 'strata') {
    if (holder === 'www') return 'Strata（portal）';
    if (/opencode/i.test(holder)) return 'Strata（OpenCode）';
    return holder ? `Strata（${holder}）` : 'Strata';
  }
  if (kind === 'ollama') return holder ? `ollama（${holder}）` : 'ollama';
  return holder || 'GPU 使用権';
}

function leasePreventionLabels(lease, state) {
  const owner = leaseOwnerLabel(lease);
  const bits = [lease?.kind, lease?.job, lease?.issue].filter(Boolean);
  const detail = bits.length ? `${owner}（${bits.join(' / ')}）` : owner;
  if (state === 'grace') {
    return {
      labelShort: `${owner}の解放猶予`,
      label: `GPU 使用権の解放猶予: ${detail}`,
    };
  }
  if (state === 'active') {
    return { labelShort: owner, label: `GPU 使用権: ${detail}` };
  }
  return { labelShort: 'GPU 使用権の保持', label: 'GPU 使用権の保持（持ち主は確認できません）' };
}

function normalizeLease(raw, isLast = false) {
  if (!raw || typeof raw !== 'object' || !raw.holder) return null;
  return {
    holder: String(raw.holder),
    kind: String(raw.kind || ''),
    job: String(raw.job || ''),
    issue: String(raw.issue || ''),
    startedAt: epochMs(raw.started_at ?? raw.startedAt),
    expiresAt: epochMs(raw.expires_at ?? raw.expiresAt),
    releasedAt: isLast ? epochMs(raw.released_at ?? raw.releasedAt) : null,
    graceUntil: isLast ? epochMs(raw.grace_until ?? raw.graceUntil) : null,
  };
}

/**
 * desktop の comfy-sleep（OS アイドル + comfy 側保持）、lease 用 keeper、
 * GPU 使用権受付を 1 つの表示用スナップショットに寄せる。
 * keeper のスクリプト名ではなく、実際に使用権を持っている（持っていた）
 * holder / kind で理由を付ける。
 */
export function mergePcSleepSnapshot({ desktop = null, leaseKeeper = null, leaseStatus = null, nowMs = Date.now() } = {}) {
  const nowSec = Math.floor(nowMs / 1000);
  const keeperAtMs = epochMs(leaseKeeper?.at);
  const keeperFresh = keeperAtMs != null && nowMs - keeperAtMs >= -10_000 && nowMs - keeperAtMs < 120_000;
  const keeper = leaseKeeper
    ? {
        holding: Boolean(leaseKeeper.holding),
        untilEpoch: Number.isFinite(Number(leaseKeeper.until)) && Number(leaseKeeper.until) > 0
          ? Math.floor(Number(leaseKeeper.until))
          : null,
        at: leaseKeeper.at || null,
        fresh: keeperFresh,
        missing: Boolean(leaseKeeper.missing),
      }
    : null;
  const lease = normalizeLease(leaseStatus);
  const lastLease = normalizeLease(leaseStatus?.last_lease ?? leaseStatus?.lastLease, true);
  const leaseActive = Boolean(lease && lease.expiresAt != null && lease.expiresAt > nowMs);

  const preventions = [];

  if (keeper?.holding && keeper.fresh && keeper.untilEpoch && keeper.untilEpoch > nowSec) {
    let attributed = null;
    let state = 'unknown';
    if (leaseActive) {
      attributed = lease;
      state = 'active';
    } else if (lastLease?.graceUntil && lastLease.graceUntil >= keeper.untilEpoch * 1000 - 90_000) {
      attributed = lastLease;
      state = 'grace';
    } else if (lease) {
      attributed = lease;
      state = 'active';
    }
    const labels = leasePreventionLabels(attributed, state);
    preventions.push({
      key: 'lease',
      untilEpoch: keeper.untilEpoch,
      state,
      grace: state === 'grace',
      holder: attributed?.holder || null,
      kind: attributed?.kind || null,
      job: attributed?.job || null,
      issue: attributed?.issue || null,
      labelShort: labels.labelShort,
      label: labels.label,
    });
  }

  const manualUntilMs = epochMs(desktop?.comfyManualUntil ?? desktop?.requestedUntil);
  if (manualUntilMs && manualUntilMs > nowMs && desktop?.keepAwakeRunning) {
    preventions.push({
      key: 'manual',
      untilEpoch: Math.floor(manualUntilMs / 1000),
      state: 'active',
      labelShort: '手動延長',
      label: 'ポータルのスリープ防止（延長ボタン）',
    });
  }

  const activityMs = epochMs(desktop?.comfyLastActivityAt);
  const windowMinutes = Number(desktop?.comfyWindowMinutes);
  let comfyUntilMs = null;
  if (activityMs && Number.isFinite(windowMinutes) && windowMinutes > 0) {
    comfyUntilMs = activityMs + windowMinutes * 60_000;
  }
  if (comfyUntilMs && comfyUntilMs > nowMs) {
    preventions.push({
      key: 'comfy_post',
      untilEpoch: Math.floor(comfyUntilMs / 1000),
      state: 'active',
      activityEpoch: Math.floor(activityMs / 1000),
      windowMinutes,
      labelShort: 'ComfyUI生成後の保持',
      label: `ComfyUI の生成後の保持（${new Date(activityMs).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })} の生成 + ${windowMinutes}分）`,
    });
  } else if (desktop?.comfyPreventing && desktop?.holdUntil) {
    const heldMs = epochMs(desktop.holdUntil);
    const explainedByManual = manualUntilMs && heldMs && Math.abs(heldMs - manualUntilMs) <= 90_000;
    if (heldMs && heldMs > nowMs && !explainedByManual) {
      preventions.push({
        key: 'comfy_post',
        untilEpoch: Math.floor(heldMs / 1000),
        state: 'active',
        unknownReason: true,
        labelShort: 'ComfyUI側の保持',
        label: 'ComfyUI 側の保持（理由は取れていない）',
      });
    }
  }

  const sleepDisabled = Boolean(desktop?.sleepDisabled);
  const idleMs = epochMs(desktop?.idleSleepAt);
  const remainingIdleSec = sleepDisabled
    ? null
    : idleMs == null
      ? null
      : Math.max(0, Math.round((idleMs - nowMs) / 1000));
  let effectiveMs = null;
  if (!sleepDisabled) {
    const candidates = [];
    if (idleMs) candidates.push(idleMs);
    for (const item of preventions) candidates.push(item.untilEpoch * 1000);
    if (candidates.length) effectiveMs = Math.max(...candidates);
  }

  const available = Boolean(desktop?.available && desktop?.ok !== false || keeper?.fresh);
  return {
    available,
    enabled: true,
    observedAt: isoFromMs(nowMs),
    desktop: desktop || null,
    lease,
    lastLease,
    leaseKeeper: keeper,
    preventions,
    prevented: preventions.length > 0,
    idleSleepAt: desktop?.idleSleepAt || null,
    remainingIdleSec,
    sleepAt: isoFromMs(effectiveMs),
    remainingSec: effectiveMs == null ? null : Math.max(0, Math.round((effectiveMs - nowMs) / 1000)),
    comfySleepAt: desktop?.sleepAt || null,
    comfyRemainingSec: typeof desktop?.remainingSec === 'number' ? desktop.remainingSec : null,
    // 既存の表示コードが使う最小限の互換フィールド
    pcTime: desktop?.pcTime || null,
    loggedOn: desktop?.loggedOn ?? null,
    sessionState: desktop?.sessionState || null,
    timeoutMinutes: desktop?.timeoutMinutes ?? null,
    displayTimeoutMinutes: desktop?.displayTimeoutMinutes ?? null,
    sleepDisabled,
    idleStartBasis: desktop?.idleStartBasis || null,
    idleStartMinutes: desktop?.idleStartMinutes ?? null,
    idleMinutes: desktop?.idleMinutes ?? null,
    estimateBasis: desktop?.estimateBasis || desktop?.idleStartBasis || null,
    estimateModel: desktop?.estimateModel || null,
    holdActive: Boolean(desktop?.holdActive),
    holdUntil: desktop?.holdUntil || null,
    requestedUntil: desktop?.requestedUntil || null,
    keepAwakeRunning: Boolean(desktop?.keepAwakeRunning),
    statusFileFresh: Boolean(desktop?.statusFileFresh),
    fetchedAt: isoFromMs(nowMs),
    error: available ? undefined : (desktop?.error || 'PC のスリープ状態を取得できませんでした'),
  };
}

async function fetchDesktopSleep(config) {
  const result = await runSsh(config, [
    'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', config.script, '-Status', '-TaskName', config.task,
  ], config.timeoutMs);
  if (!result.ok) {
    return { available: false, error: `PC のスリープ状態を取得できませんでした（${lastLine(result)}）` };
  }
  const data = parseJsonOutput(result.stdout);
  if (!data || data.ok !== true) {
    return { available: false, error: data?.error || 'PC のスリープ状態を読み取れませんでした' };
  }
  return { available: true, ...data };
}

async function fetchLeaseKeeperStatus(config) {
  const dir = `C:\\Users\\${config.user}\\AppData\\Local\\opencode-remote`;
  const script = `
$dir = '${dir}'
$out = @{}
try {
  $j = Get-Content -LiteralPath "$dir\\keep-awake.status.json" -Raw -ErrorAction Stop | ConvertFrom-Json
  $out.holding = [bool]$j.holding
  $out.until = [int64]$j.until
  $out.at = [string]$j.at
} catch { $out.missing = $true }
ConvertTo-Json -Compress -InputObject $out
`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const result = await runSsh(config, [
    'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded,
  ], config.timeoutMs);
  if (!result.ok) return null;
  return parseJsonOutput(result.stdout);
}

async function fetchLeaseStatus(config) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL('/status', config.leaseUrl);
    } catch {
      resolve(null);
      return;
    }
    const client = target.protocol === 'https:' ? https : http;
    const request = client.get(target, { timeout: config.leaseTimeoutMs }, (response) => {
      const chunks = [];
      response.setEncoding('utf8');
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        if (response.statusCode !== 200) {
          resolve(null);
          return;
        }
        try {
          resolve(JSON.parse(chunks.join('')));
        } catch {
          resolve(null);
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', () => resolve(null));
  });
}

let cache = { at: 0, value: null };

/** SSH で PC のスリープ状態を取得する。失敗しても例外にせず available:false を返す。 */
export async function readPcSleep({ force = false } = {}) {
  const config = pcPowerConfig();
  if (!config.enabled) {
    return { available: false, enabled: false, error: config.configError || 'スリープ制御は設定されていません' };
  }
  if (!force && cache.value && Date.now() - cache.at < config.cacheMs) return cache.value;
  const [desktop, leaseKeeper, leaseStatus] = await Promise.all([
    fetchDesktopSleep(config),
    fetchLeaseKeeperStatus(config),
    fetchLeaseStatus(config),
  ]);
  const value = mergePcSleepSnapshot({
    desktop: desktop?.available ? desktop : null,
    leaseKeeper,
    leaseStatus,
  });
  if (!value.available && desktop?.error) value.error = desktop.error;
  cache = { at: Date.now(), value };
  return value;
}

/** PC のスリープを minutes 分延長する（0 なら解除して OS のスリープ設定に任せる）。 */
export async function extendPcSleep(minutes) {
  const config = pcPowerConfig();
  if (!config.enabled) {
    const error = new Error(config.configError || 'スリープ制御は設定されていません');
    error.statusCode = 400;
    throw error;
  }
  const value = Number(minutes);
  // 0 means "clear": drop the extension and let the OS sleep timer decide.
  if (!Number.isSafeInteger(value) || value < 0 || value > config.maxExtendMinutes) {
    const error = new Error(`minutes は 0（解除）または 1〜${config.maxExtendMinutes} の整数で指定してください`);
    error.statusCode = 400;
    throw error;
  }
  const result = await runSsh(config, [
    'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', config.script, '-ExtendMinutes', String(value), '-TaskName', config.task,
  ], config.timeoutMs);
  if (!result.ok) {
    const error = new Error(`PC のスリープ延長を実行できませんでした（${lastLine(result)}）`);
    error.statusCode = 502;
    throw error;
  }
  const data = parseJsonOutput(result.stdout);
  if (!data) {
    const error = new Error('PC のスリープ延長の結果を読み取れませんでした');
    error.statusCode = 502;
    throw error;
  }
  if (data.ok !== true) {
    let message = data.error || 'PC のスリープ延長を実行できませんでした';
    if (data.loggedOn === false) message = 'PC にログオンしているユーザーがいません。ログオンしてから再試行してください';
    else if (data.taskRun === false) message = 'keep_awake タスクを開始できませんでした';
    const error = new Error(message);
    error.statusCode = 502;
    throw error;
  }
  cache = { at: 0, value: null };
  return { ...data, enabled: true };
}
