#!/usr/bin/env node
/** Abdo Proxy 3.2.0 | Local Responses and Chat Completions relay. */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8787,
  upstream: 'https://api.example.com/v1',
  // Global model deny-list applied to EVERY provider/mode. Per-mode entries are
  // added on top of this list; set to [] in config.json to disable globally.
  blockedModels: ['gpt-6-luna'],
  // Response-side model integrity (anti-fallback): inspect upstream response
  // headers, JSON bodies and SSE events and reject any response that reports a
  // different model than the one sent upstream. When requireResponseModel is
  // true, responses that never report which model served them are rejected
  // too (fail closed). Both can be disabled in config.json if ever needed.
  blockModelFallback: true,
  requireResponseModel: true,
  allowModelRewrites: false,
  inspectFullStream: true,
  directOpenAIOnly: false,
  quarantineOnConflict: true,
  maxStreamEvents: 50000,
  pricing: [],
  maxResponseBytes: 32 * 1024 * 1024,
  // Max time to wait for upstream response headers for one attempt.
  headerTimeoutMs: 180000,
  // Once upstream sent SSE headers but before any real content arrives, max
  // silence (no bytes at all) before the attempt is abandoned and retried.
  precommitStallTimeoutMs: 120000,
  // How often SSE comment heartbeats are written to Codex while waiting.
  heartbeatIntervalMs: 5000,
  // If no upstream headers have arrived after this long, open the 200 SSE
  // stream to Codex early (with heartbeats) so client-side timeouts can't fire.
  earlyHeadersGraceMs: 3000,
  // Retry backoff: exponential from initial to max, with +/- jitter.
  backoffInitialMs: 500,
  backoffMaxMs: 5000,
  backoffJitter: 0.25,
  // Cap on Retry-After we are willing to honour (ms).
  retryAfterMaxMs: 60000,
  maxBodyBytes: 64 * 1024 * 1024,
  logFile: 'proxy.log',
  retryHttpStatuses: [408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529],
  retryErrorCodes: [
    'gateway_queue_full',
    'server_is_overloaded',
    'overloaded',
    'overloaded_error',
    'rate_limit_exceeded',
    'rate_limit_error',
    'server_error',
    'internal_error',
    'service_unavailable',
    'temporarily_unavailable',
    'too_many_requests',
    'capacity_exceeded',
  ],
};

/**
 * Canonical form used ONLY for policy comparisons (blocked/allowed matching).
 * Matching is case-insensitive, ignores surrounding whitespace and accepts a
 * provider-prefixed name such as "openai/gpt-6-luna" for the rule "gpt-6-luna".
 * The model string sent upstream is never rewritten by this helper.
 */
function canonicalModel(value) {
  let s = String(value ?? '').trim();
  if (!s) return '';
  const slash = s.lastIndexOf('/');
  if (slash >= 0 && slash < s.length - 1) s = s.slice(slash + 1);
  return s.trim().toLowerCase();
}

/** Accept an array or a comma/newline separated string; trims and dedupes. */
function normalizeModelList(raw) {
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\n,]+/) : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const value = String(item ?? '').trim();
    const key = value;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

/** Accept an object or "from = to" lines (one per line) for modelAliases. */
function normalizeAliases(raw) {
  let src = raw;
  if (typeof raw === 'string') {
    const map = {};
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*([^=]+?)\s*=\s*(\S.*?)\s*$/.exec(line);
      if (m) map[m[1].trim()] = m[2].trim();
    }
    src = map;
  }
  if (!src || typeof src !== 'object' || Array.isArray(src)) return {};
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    const from = String(k ?? '').trim();
    const to = String(v ?? '').trim();
    if (from && to) out[from] = to;
  }
  return out;
}

function findModelRule(list, model) {
  const key = canonicalModel(model);
  if (!key) return null;
  for (const rule of list || []) {
    if (canonicalModel(rule) === key) return rule;
  }
  return null;
}

// Headers that must never be supplied by per-provider config (managed by the
// proxy itself: Host/content-length/hop-by-hop/auth).
const RESERVED_UPSTREAM_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'accept-encoding',
  'expect',
  'authorization',
]);

/** Normalize per-provider extra headers (object or "Name: value" lines). */
function normalizeUpstreamHeaders(raw, fail) {
  let src = raw;
  if (typeof raw === 'string') {
    const map = {};
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const idx = line.indexOf(':');
      if (idx <= 0) fail('Extra headers must use "Name: value" (one per line)');
      map[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    src = map;
  }
  if (src == null) return {};
  if (typeof src !== 'object' || Array.isArray(src)) fail('headers must be an object or "Name: value" lines');
  const out = {};
  const seen = new Set();
  for (const [k0, v0] of Object.entries(src)) {
    const name = String(k0 ?? '').trim();
    const value = String(v0 ?? '').trim();
    if (!name) continue;
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) fail(`invalid header name "${name}"`);
    if (/[\r\n\0]/.test(value)) fail(`invalid value for header "${name}"`);
    const lower = name.toLowerCase();
    if (RESERVED_UPSTREAM_HEADERS.has(lower)) fail(`header "${name}" is managed by the proxy; use bearerToken for Authorization`);
    if (seen.has(lower)) continue;
    seen.add(lower);
    if (value) out[name] = value;
  }
  return out;
}

function toUpstreamEntry(raw, fallbackName, { strictLists = false } = {}) {
  if (!raw || typeof raw !== 'object') throw new Error(`invalid upstream entry (${fallbackName})`);
  const name = String(raw.name || fallbackName || '').trim();
  const baseUrl = String(raw.baseUrl || raw.url || '').trim().replace(/\/+$/, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(name)) throw new Error(`upstream entry ${fallbackName} needs a name`);
  if (!baseUrl) throw new Error(`upstream "${name}" needs a baseUrl`);
  let url;
  try { url = new URL(baseUrl); } catch { throw new Error('Invalid provider URL'); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || /[?#]/.test(baseUrl))
    throw new Error('Use an HTTP(S) endpoint without credentials, query or fragment.');
  const out = { name, baseUrl };
  // Optional per-mode credential. When omitted, the client's Authorization
  // header is forwarded unchanged (legacy single-upstream behaviour).
  if (raw.bearerToken) out.bearerToken = String(raw.bearerToken).trim();
  // Optional per-mode model: the outgoing request body's "model" field is
  // rewritten to this value so each upstream receives its own model name.
  if (typeof raw.model === 'string' && raw.model.trim()) out.model = raw.model.trim();
  // Optional per-mode modelAliases: map specific unsupported model names to a
  // working model on that upstream without overwriting supported models.
  const aliases = normalizeAliases(raw.modelAliases);
  if (Object.keys(aliases).length) out.modelAliases = aliases;
  // Optional headers are local provider configuration only.
  if (raw.headers != null) {
    const headers = normalizeUpstreamHeaders(raw.headers, (msg) => {
      throw new Error(`mode "${name}": ${msg}`);
    });
    if (Object.keys(headers).length) out.headers = headers;
  }
  // Optional strict model policy (no silent fallback):
  // - blockedModels: reject these requested/final models locally with HTTP 400.
  // - allowedModels: allow ONLY these requested/final models; reject all others.
  // Deny rules include prefixed variants. Strict allow lists also require the exact string.
  for (const key of ['blockedModels', 'allowedModels']) {
    if (raw[key] == null) continue;
    if (strictLists && !Array.isArray(raw[key])) {
      throw new Error(`mode "${name}": ${key} must be an array of model names`);
    }
    const list = normalizeModelList(raw[key]);
    if (list.length) {
      out[key] = list;
    } else if (key === 'allowedModels') {
      throw new Error(`mode "${name}": allowedModels is empty; remove it to allow all models`);
    }
  }
  return out;
}

function loadConfig() {
  let fileCfg = {};
  const env = process.env;
  // An explicit ABDO_PROXY_CONFIG path is authoritative: if it exists we parse
  // it strictly (never fail open); if it does not exist yet AND env modes are
  // NOT provided, fail closed unless it's explicitly intended for creation.
  const explicitCfgPath = env.ABDO_PROXY_CONFIG;
  const cfgCandidates = [path.join(__dirname, 'config.json'), path.join(__dirname, '..', 'config.json')];
  const cfgPath = explicitCfgPath || cfgCandidates.find((p) => fs.existsSync(p)) || cfgCandidates[0];
  let fileExists = false;
  try {
    fileExists = fs.existsSync(cfgPath);
  } catch {
    fileExists = false;
  }
  const hasEnvModes = !!(env.CHATFLOWAI_MODES || env.CHATFLOWAI_UPSTREAMS || env.CHATFLOWAI_UPSTREAM);
  if (explicitCfgPath && !fileExists && !hasEnvModes) {
    throw new Error(`ABDO_PROXY_CONFIG points to a missing file: ${explicitCfgPath}`);
  }
  if (fileExists) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch (e) {
      // Never include raw JSON contents/snippets (which could contain API keys).
      throw new Error(`invalid config file ${cfgPath} (${e.code || e.name || 'parse_error'})`);
    }
    if (!fileCfg || typeof fileCfg !== 'object' || Array.isArray(fileCfg)) {
      throw new Error(`invalid config file ${cfgPath}: top-level JSON value must be an object`);
    }
  }
  if (!fileExists && !hasEnvModes) {
    throw new Error(`no configuration found (looked for ${cfgCandidates.join(', ')}; or set CHATFLOWAI_MODES)`);
  }
  const cfg = { ...DEFAULTS, ...fileCfg };
  cfg.configPath = cfgPath;
  if (env.CHATFLOWAI_GLOBAL_BLOCKED_MODELS !== undefined) {
    cfg.blockedModels = env.CHATFLOWAI_GLOBAL_BLOCKED_MODELS;
  } else if (fileCfg.blockedModels != null && !Array.isArray(fileCfg.blockedModels)) {
    throw new Error('top-level blockedModels must be an array of model names');
  }
  cfg.globalBlockedModels = normalizeModelList(cfg.blockedModels);
  if (env.CHATFLOWAI_PROXY_HOST) cfg.host = env.CHATFLOWAI_PROXY_HOST;
  if (env.CHATFLOWAI_PROXY_PORT) cfg.port = Number(env.CHATFLOWAI_PROXY_PORT);
  if (env.CHATFLOWAI_PROXY_LOG) cfg.logFile = env.CHATFLOWAI_PROXY_LOG;
  if (env.CHATFLOWAI_BLOCK_MODEL_FALLBACK !== undefined) cfg.blockModelFallback = !/^(0|false|no|off)$/i.test(env.CHATFLOWAI_BLOCK_MODEL_FALLBACK);
  if (env.CHATFLOWAI_REQUIRE_RESPONSE_MODEL !== undefined) cfg.requireResponseModel = !/^(0|false|no|off)$/i.test(env.CHATFLOWAI_REQUIRE_RESPONSE_MODEL);
  for (const key of ['blockModelFallback', 'requireResponseModel', 'allowModelRewrites', 'inspectFullStream', 'directOpenAIOnly','quarantineOnConflict']) {
    if (typeof cfg[key] !== 'boolean') throw new Error(key + ' must be a boolean');
  }
  if (cfg.directOpenAIOnly) Object.assign(cfg, exactPolicy());
  if (!Number.isSafeInteger(cfg.maxStreamEvents) || cfg.maxStreamEvents < 1) throw new Error('Invalid maxStreamEvents');
  if (!Array.isArray(cfg.pricing) || cfg.pricing.some(p => !p || typeof p.provider !== 'string' ||
      typeof p.model !== 'string' || ![p.input,p.output,p.cached ?? p.input].every(v => Number.isFinite(v) && v >= 0))) {
    throw new Error('Invalid pricing. Set provider, model and USD per million input and output tokens.');
  }
  if (!Number.isSafeInteger(cfg.maxResponseBytes) || cfg.maxResponseBytes < 1) throw new Error('Invalid maxResponseBytes');
  // Optional tuning overrides (useful for tests).
  if (env.CHATFLOWAI_HEARTBEAT_MS) cfg.heartbeatIntervalMs = Number(env.CHATFLOWAI_HEARTBEAT_MS);
  if (env.CHATFLOWAI_EARLY_GRACE_MS) cfg.earlyHeadersGraceMs = Number(env.CHATFLOWAI_EARLY_GRACE_MS);
  if (env.CHATFLOWAI_BACKOFF_INITIAL_MS) cfg.backoffInitialMs = Number(env.CHATFLOWAI_BACKOFF_INITIAL_MS);
  if (env.CHATFLOWAI_BACKOFF_MAX_MS) cfg.backoffMaxMs = Number(env.CHATFLOWAI_BACKOFF_MAX_MS);
  if (env.CHATFLOWAI_HEADER_TIMEOUT_MS) cfg.headerTimeoutMs = Number(env.CHATFLOWAI_HEADER_TIMEOUT_MS);
  if (env.CHATFLOWAI_STALL_TIMEOUT_MS) cfg.precommitStallTimeoutMs = Number(env.CHATFLOWAI_STALL_TIMEOUT_MS);
  if (!Number.isInteger(cfg.port) || cfg.port <= 0 || cfg.port > 65535) {
    throw new Error(`invalid port: ${cfg.port}`);
  }
  cfg.logPath = path.isAbsolute(cfg.logFile) ? cfg.logFile : path.join(__dirname, cfg.logFile);

  // Modes (upstreams). Precedence:
  // CHATFLOWAI_MODES / CHATFLOWAI_UPSTREAMS (JSON array) >
  // CHATFLOWAI_UPSTREAM (single URL) > config.json "modes" / "upstreams" >
  // legacy "upstream".
  const envModes = env.CHATFLOWAI_MODES || env.CHATFLOWAI_UPSTREAMS;
  const fileModes = Array.isArray(fileCfg.modes) && fileCfg.modes.length ? fileCfg.modes : fileCfg.upstreams;
  let list;
  let configSource = '';
  if (envModes) {
    let parsed;
    try {
      parsed = JSON.parse(envModes);
    } catch (e) {
      throw new Error(`invalid CHATFLOWAI_MODES JSON (${e.name || 'parse_error'})`);
    }
    if (!Array.isArray(parsed) || !parsed.length) throw new Error('CHATFLOWAI_MODES must be a non-empty JSON array');
    list = parsed.map((u, i) => toUpstreamEntry(u, `env${i + 1}`, { strictLists: true }));
    configSource = env.CHATFLOWAI_MODES ? 'env:CHATFLOWAI_MODES' : 'env:CHATFLOWAI_UPSTREAMS';
  } else if (env.CHATFLOWAI_UPSTREAM) {
    list = [toUpstreamEntry({ name: 'env', baseUrl: env.CHATFLOWAI_UPSTREAM }, 'env', { strictLists: true })];
    configSource = 'env:CHATFLOWAI_UPSTREAM';
  } else if (Array.isArray(fileModes) && fileModes.length) {
    list = fileModes.map((u, i) => toUpstreamEntry(u, `mode${i + 1}`, { strictLists: true }));
    configSource = `file:${cfgPath}`;
  } else if (fileCfg.upstream) {
    list = [toUpstreamEntry({ name: 'default', baseUrl: cfg.upstream }, 'default', { strictLists: true })];
    configSource = `file:${cfgPath}:legacy-upstream`;
  } else {
    throw new Error(`config file ${cfgPath} defines no modes/upstreams`);
  }
  const names = new Set();
  for (const u of list) {
    if (names.has(u.name)) throw new Error(`duplicate mode name "${u.name}"`);
    names.add(u.name);
  }
  cfg.configSource = configSource;
  cfg.upstreams = list;
  const wanted = String(env.CHATFLOWAI_DEFAULT_MODE || env.CHATFLOWAI_ACTIVE_UPSTREAM || cfg.defaultMode || cfg.activeUpstream || '').trim();
  if (wanted && !names.has(wanted)) {
    throw new Error(`default mode "${wanted}" not found (modes: ${[...names].join(', ')})`);
  }
  const firstActive = wanted || list[0].name;
  cfg.activeUpstream = firstActive;
  cfg.upstream = list.find((u) => u.name === firstActive).baseUrl;
  cfg.retryStatusSet = new Set(cfg.retryHttpStatuses.map(Number));
  cfg.retryCodes = new Set(cfg.retryErrorCodes.map((s) => String(s).toLowerCase()));
  return cfg;
}

const cfg = loadConfig();

// Holds follow the endpoint across provider renames. Persist only opaque
// endpoint IDs and incident references, separately from provider credentials.
const holdFile = cfg.configPath + '.holds.json';
const routeId = mode => crypto.createHash('sha256').update(new URL(mode.baseUrl).href.toLowerCase()).digest('hex');
const holds = new Map();
let holdsSaved = true;
if (fs.existsSync(holdFile)) {
  let saved;
  try { saved = JSON.parse(fs.readFileSync(holdFile,'utf8')); } catch { throw Error('Unreadable provider holds file'); }
  if (!Array.isArray(saved)) throw Error('Invalid provider holds file');
  for (const entry of saved) {
    if (!/^[a-f0-9]{64}$/.test(entry?.route) || !/^[a-f0-9]{8}$/.test(entry?.id) ||
        !Number.isSafeInteger(entry?.at) || entry.at < 0) throw Error('Invalid provider hold');
    holds.set(entry.route, {id:entry.id, at:entry.at});
  }
}
function saveHolds() {
  const tmp = holdFile + '.' + process.pid + '.tmp';
  try {
    const records = Array.from(holds, ([route, record]) => ({route, ...record}));
    fs.writeFileSync(tmp, JSON.stringify(records), {mode:0o600});
    fs.renameSync(tmp, holdFile);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    return false;
  }
}
function holdEndpoint(mode, stats) {
  const route = routeId(mode);
  if (!cfg.quarantineOnConflict) return;
  if (holds.has(route)) {
    if (!holdsSaved) holdsSaved = saveHolds();
    return;
  }
  holds.set(route, {id:stats.id, at:Date.now()});
  holdsSaved = saveHolds();
  logEvent({event:'provider_held', mode:mode.name, id:stats.id, persisted:holdsSaved});
}
function recordUsage(stats, usage) {
  if (!usage || typeof usage !== 'object') return;
  const input = usage.input_tokens ?? usage.prompt_tokens;
  const output = usage.output_tokens ?? usage.completion_tokens;
  const cached = usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0;
  if (![input,output,cached].every(v => Number.isSafeInteger(v) && v >= 0) || cached > input) return;
  const rates = cfg.pricing.find(p => p.provider === stats.mode && p.model === stats.upstreamModel);
  const usd = rates ? ((input-cached)*rates.input + cached*(rates.cached ?? rates.input) + output*rates.output)/1e6 : null;
  stats.usage = {input, output, cached, usd};
}

// Default mode for /v1/* requests; switchable at runtime for NEW requests via
// POST /__chatflowai/mode {"name":"..."} (in-flight requests keep the mode
// they started with). /m/<mode>/v1/* requests always use that explicit mode.
let defaultModeName = cfg.activeUpstream;

function getMode(name) {
  return cfg.upstreams.find((u) => u.name === name) || null;
}

// ---------------------------------------------------------------------------
// Windows startup + shortcut settings (HKCU Run, Desktop, Start Menu)
// ---------------------------------------------------------------------------
const IS_WINDOWS = process.platform === 'win32';
const STARTUP_REG_KEY = process.env.ABDO_PROXY_STARTUP_REG_KEY || 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const STARTUP_VALUE_SERVER = process.env.ABDO_PROXY_STARTUP_VALUE_SERVER || 'AbdoProxyServer';
const STARTUP_VALUE_DASHBOARD = process.env.ABDO_PROXY_STARTUP_VALUE_DASHBOARD || 'AbdoProxyDashboard';
const SHORTCUT_NAME = 'Abdo Proxy.lnk';
const knownFolderCache = new Map();

function settingsError(message, status = 500) {
  const err = new Error(message);
  err.httpStatus = status;
  return err;
}

function runReg(args) {
  try {
    return spawnSync('reg.exe', args, { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  } catch (e) {
    return { error: e, status: null, stdout: '', stderr: '' };
  }
}

function regValueExists(name) {
  const r = runReg(['query', STARTUP_REG_KEY, '/v', name]);
  return !r.error && r.status === 0;
}

function regSetValue(name, value) {
  const r = runReg(['add', STARTUP_REG_KEY, '/v', name, '/t', 'REG_SZ', '/d', value, '/f']);
  if (r.error || r.status !== 0) throw settingsError('Could not update the Windows startup registry entry.', 500);
}

function regDeleteValue(name) {
  if (!regValueExists(name)) return;
  const r = runReg(['delete', STARTUP_REG_KEY, '/v', name, '/f']);
  if (r.error || r.status !== 0) throw settingsError('Could not remove the Windows startup registry entry.', 500);
}

function windowsKnownFolder(name) {
  const override = name === 'Desktop' ? process.env.ABDO_PROXY_DESKTOP_DIR : name === 'Programs' ? process.env.ABDO_PROXY_STARTMENU_DIR : '';
  if (override) return override;
  if (knownFolderCache.has(name)) return knownFolderCache.get(name);
  let dir = '';
  if (IS_WINDOWS) {
    const r = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `[Environment]::GetFolderPath('${name}')`], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
    if (!r.error && r.status === 0) {
      const lines = String(r.stdout || '')
        .trim()
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      dir = lines[lines.length - 1] || '';
    }
  }
  if (!dir) {
    const home = process.env.USERPROFILE || os.homedir();
    if (name === 'Desktop') dir = path.join(home, 'Desktop');
    else if (name === 'Programs') dir = path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  }
  if (dir) knownFolderCache.set(name, dir);
  return dir;
}

function launcherPaths() {
  return {
    all: path.join(__dirname, 'start-abdo-proxy.vbs'),
    server: path.join(__dirname, 'start-hidden.vbs'),
    dashboard: path.join(__dirname, 'start-dashboard-hidden.vbs'),
  };
}

function getStartupInfo() {
  if (!IS_WINDOWS) return { supported: false, enabled: false, partial: false, launchersReady: false };
  const launchers = launcherPaths();
  const launchersReady = fs.existsSync(launchers.server) && fs.existsSync(launchers.dashboard);
  const serverEntry = regValueExists(STARTUP_VALUE_SERVER);
  const dashboardEntry = regValueExists(STARTUP_VALUE_DASHBOARD);
  return {
    supported: true,
    enabled: serverEntry && dashboardEntry,
    partial: serverEntry !== dashboardEntry,
    launchersReady,
    entries: { server: serverEntry, dashboard: dashboardEntry },
  };
}

function getShortcutInfo() {
  if (!IS_WINDOWS) {
    return { supported: false, launchersReady: false, desktop: { exists: false }, startMenu: { exists: false } };
  }
  const launchers = launcherPaths();
  const desktopDir = windowsKnownFolder('Desktop');
  const programsDir = windowsKnownFolder('Programs');
  return {
    supported: true,
    launchersReady: fs.existsSync(launchers.all),
    desktop: { exists: !!desktopDir && fs.existsSync(path.join(desktopDir, SHORTCUT_NAME)) },
    startMenu: { exists: !!programsDir && fs.existsSync(path.join(programsDir, SHORTCUT_NAME)) },
  };
}

function getPlatformSettingsInfo() {
  return {
    platform: process.platform,
    windows: IS_WINDOWS,
    startup: getStartupInfo(),
    shortcuts: getShortcutInfo(),
  };
}

function setStartupEnabled(enabled) {
  if (!IS_WINDOWS) throw settingsError('Windows startup settings are only available on Windows.', 400);
  const launchers = launcherPaths();
  if (enabled) {
    if (!fs.existsSync(launchers.server) || !fs.existsSync(launchers.dashboard)) {
      throw settingsError('Launcher files start-hidden.vbs / start-dashboard-hidden.vbs were not found next to server.mjs. Re-run install-abdo-proxy.ps1 or update-abdo-proxy.ps1 first.', 400);
    }
    regSetValue(STARTUP_VALUE_SERVER, `wscript.exe "${launchers.server}"`);
    regSetValue(STARTUP_VALUE_DASHBOARD, `wscript.exe "${launchers.dashboard}"`);
  } else {
    regDeleteValue(STARTUP_VALUE_SERVER);
    regDeleteValue(STARTUP_VALUE_DASHBOARD);
  }
}

function createShortcutFiles() {
  if (!IS_WINDOWS) throw settingsError('Windows shortcuts can only be created on Windows.', 400);
  const launchers = launcherPaths();
  if (!fs.existsSync(launchers.all)) {
    throw settingsError('Launcher file start-abdo-proxy.vbs was not found next to server.mjs. Re-run install-abdo-proxy.ps1 or update-abdo-proxy.ps1 first.', 400);
  }
  const desktopLink = path.join(windowsKnownFolder('Desktop'), SHORTCUT_NAME);
  const startMenuLink = path.join(windowsKnownFolder('Programs'), SHORTCUT_NAME);
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    '$ws = New-Object -ComObject WScript.Shell',
    'function New-AbdoLink([string]$linkPath) {',
    '  $dir = Split-Path -Parent $linkPath',
    '  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
    '  $sc = $ws.CreateShortcut($linkPath)',
    "  $sc.TargetPath = Join-Path $env:SystemRoot 'System32\\wscript.exe'",
    "  $sc.Arguments = '\"' + $env:ABDO_LINK_LAUNCHER + '\"'",
    '  $sc.WorkingDirectory = $env:ABDO_LINK_WORKDIR',
    "  $sc.Description = 'Abdo Proxy - Codex Retry Proxy & Live Dashboard (Discord: @abdelrhman0536)'",
    '  $sc.Save()',
    '}',
    'New-AbdoLink $env:ABDO_LINK_DESKTOP',
    'New-AbdoLink $env:ABDO_LINK_STARTMENU',
  ].join('\n');
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const r = spawnSync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    {
      env: {
        ...process.env,
        ABDO_LINK_DESKTOP: desktopLink,
        ABDO_LINK_STARTMENU: startMenuLink,
        ABDO_LINK_LAUNCHER: launchers.all,
        ABDO_LINK_WORKDIR: __dirname,
      },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20000,
    },
  );
  if (r.error || r.status !== 0) {
    throw settingsError('Could not create the Desktop / Start Menu shortcuts. Check that PowerShell and Windows Script Host are available.', 500);
  }
}

// DNS-rebinding guard: only accept requests addressed to loopback or the
// configured listen host. If deliberately bound to all interfaces (0.0.0.0 / ::),
// any Host is accepted because the operator chose network exposure.
function requestHostname(req) {
  const raw = String(req.headers.host || '').trim();
  if (!raw || /[@/?#\\\s]/.test(raw)) return '';
  try {
    return new URL('http://' + raw).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

function isAllowedRequestHost(req) {
  const bound = String(cfg.host || '127.0.0.1').toLowerCase().replace(/^\[|\]$/g, '');
  if (bound === '0.0.0.0' || bound === '::') return true;
  const host = requestHostname(req);
  return !!host && (host === bound || host === '127.0.0.1' || host === 'localhost' || host === '::1');
}

function defaultMode() {
  return getMode(defaultModeName) || cfg.upstreams[0];
}

// Effective deny-list for a provider = global deny-list + provider's own list.
function effectiveBlockedModels(mode) {
  return normalizeModelList([...(cfg.globalBlockedModels || []), ...(mode?.blockedModels || [])]);
}

/**
 * Strict model policy. `requestedModel` is what Codex asked for and
 * `upstreamModel` is the model that would actually be sent (after optional
 * fixed-model / alias rewrite). Both are checked so a rewrite can never smuggle
 * a blocked model upstream. Returns {allowed:true} or a rejection descriptor.
 */
function isDirect(mode) {
  return /^https:\/\/api\.openai\.com(?::443)?\/v1$/.test(mode.baseUrl) && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0';
}

function exactPolicy() {
  return { blockModelFallback: true, requireResponseModel: true, inspectFullStream: true, allowModelRewrites: false };
}

function policyForModel(mode, requestedModel, upstreamModel, { hasBody = false, hasJsonBody = false } = {}) {
  if (hasBody && holds.has(routeId(mode))) return rejectPolicy('provider_held');
  const blocked = effectiveBlockedModels(mode);
  const reqKey = canonicalModel(requestedModel);
  const upKey = canonicalModel(upstreamModel);
  // A fixed `model` only rewrites a request that is ALREADY allowed by the
  // whitelist. It never lets an unlisted/fake model name through: when
  // allowedModels is configured, the model the client asked for must be on
  // that whitelist, and the model actually sent upstream must be on it too.
  if (!reqKey) {
    // Fail closed on restricted modes whenever a POST request carries any body
    // whose string "model" cannot be read (missing, non-string, non-JSON, or compressed).
    if ((hasBody || hasJsonBody) && mode.allowedModels?.length) {
      return { allowed: false, code: 'model_not_allowed', outcome: 'model_not_allowed', rule: 'missing_model', matched: null };
    }
  } else {
    const hit = findModelRule(blocked, requestedModel);
    if (hit) return { allowed: false, code: 'model_blocked', outcome: 'model_blocked', rule: 'blocked', matched: hit };
    if (mode.allowedModels?.length && !findModelRule(mode.allowedModels, requestedModel)) {
      return { allowed: false, code: 'model_not_allowed', outcome: 'model_not_allowed', rule: 'not_whitelisted', matched: null };
    }
  }
  if (upKey && upKey !== reqKey) {
    const hit = findModelRule(blocked, upstreamModel);
    if (hit) return { allowed: false, code: 'model_blocked', outcome: 'model_blocked', rule: 'rewrite_to_blocked', matched: hit };
    if (mode.allowedModels?.length && !findModelRule(mode.allowedModels, upstreamModel)) {
      return { allowed: false, code: 'model_not_allowed', outcome: 'model_not_allowed', rule: 'rewrite_not_whitelisted', matched: null };
    }
  }
  if (cfg.directOpenAIOnly && !isDirect(mode)) return rejectPolicy('direct_only');
  if (hasBody && cfg.blockModelFallback && !reqKey) return rejectPolicy('missing_model');
  if (hasBody && cfg.blockModelFallback && (/\s|[,|]/.test(requestedModel) ||
      /(?:^|\/)(?:auto|auto-router|router|fallback)(?:$|:)|:(?:fallback|auto)$/i.test(requestedModel))) {
    return rejectPolicy('fallback_request');
  }
  if (reqKey && cfg.blockModelFallback && mode.allowedModels && !mode.allowedModels.includes(requestedModel)) return rejectPolicy('not_whitelisted');
  if (reqKey && !cfg.allowModelRewrites && upstreamModel !== requestedModel) return rejectPolicy('rewrite_disabled');
  if (upKey && cfg.blockModelFallback && mode.allowedModels && !mode.allowedModels.includes(upstreamModel)) return rejectPolicy('rewrite_not_whitelisted');
  return { allowed: true };
}

function rejectPolicy(rule) {
  return { allowed: false, code: 'model_not_allowed', outcome: 'model_not_allowed', rule };
}

function modelBlockedMessage(mode, requestedModel, upstreamModel, decision) {
  if (decision.rule === 'provider_held') return 'Provider quarantined after a model conflict. Review the incident in Integrity before resuming.';
  const allowed = mode.allowedModels?.length ? ` Allowed models: ${mode.allowedModels.join(', ')}.` : '';
  if (decision.rule === 'direct_only') return 'Direct-only mode requires https://api.openai.com/v1 and TLS verification.';
  if (decision.rule === 'rewrite_disabled') return 'Exact model required. Choose the configured model or remove the fixed model or alias.';
  if (decision.rule === 'fallback_request') return 'Alternative models and fallback routing are disabled. Request one exact model ID.';
  if (decision.rule === 'not_whitelisted') {
    return `Model "${requestedModel}" is not on the whitelist for provider "${mode.name}".${allowed} No fallback or rewrite was sent upstream.`;
  }
  if (decision.rule === 'rewrite_not_whitelisted') {
    return `Provider "${mode.name}" would rewrite "${requestedModel || '(no model)'}" to unlisted model "${upstreamModel}".${allowed} Request rejected locally; nothing was sent upstream.`;
  }
  if (decision.rule === 'missing_model') {
    return `Provider "${mode.name}" requires an uncompressed JSON request with a string "model" field.${allowed} No fallback or rewrite was sent upstream.`;
  }
  if (decision.rule === 'rewrite_to_blocked') {
    return `Provider "${mode.name}" would rewrite "${requestedModel || '(no model)'}" to blocked model "${upstreamModel}" (rule: ${decision.matched}). Request rejected locally; nothing was sent upstream.`;
  }
  return `Model "${requestedModel}" is blocked on provider "${mode.name}" (rule: ${decision.matched}).${allowed} No fallback or rewrite was sent upstream.`;
}

function resolveAlias(aliases, model) {
  if (!aliases) return '';
  const key = canonicalModel(model);
  if (!key) return '';
  for (const [from, to] of Object.entries(aliases)) {
    if (canonicalModel(from) === key) return to;
  }
  return '';
}

// ---------------------------------------------------------------------------
// Model IDs are opaque. Only deny lists may ignore case and provider prefixes.
// Only the API envelope can establish a match. Routing metadata can contradict
// it, but echoed request metadata, generated text and tool arguments cannot.
const MODEL_KEYS = new Set([
  'model', 'modelname', 'modelid', 'modelslug', 'actualmodel', 'servedmodel',
  'resolvedmodelid', 'upstreammodelid', 'servedmodelid', 'backendmodelid', 'routedmodelid',
  'selectedmodelid', 'providermodelid', 'deploymentmodelid', 'modelalias', 'basemodel',
  'upstreammodel', 'responsemodel', 'routedmodel', 'backendmodel', 'providermodel',
  'inferencemodel', 'deploymentmodel', 'modelversion', 'modelactual', 'actualmodelid', 'realmodel', 'realmodelid', 'effectivemodelid', 'finalmodel', 'finalmodelid', 'executedmodel', 'executedmodelid', 'originmodel', 'resolvedmodel', 'usedmodel', 'modelused', 'effectivemodel', 'selectedmodel',
]);
const ROUTE_KEYS = new Set(['response', 'data', 'result', 'metadata', 'meta', 'routing', 'route', 'provider', 'usage', 'system', 'deployment', 'choices', 'upstream', 'gateway', 'backend', 'inference', 'router', 'modelinfo', 'providerinfo', 'responsemetadata', 'providermetadata', 'routingmetadata', 'routinginfo', 'routingdetails', 'routinghistory', 'modelrouting', 'modelmetadata', 'upstreammetadata']);
const normalizedField = key => key.toLowerCase().replace(/[-_]/g, '');
const noFallback = value => value == null || value === false || value === 0 ||
  (typeof value === 'string' && /^(false|0|no|none|off|null|-)$/i.test(value.trim()));
const routingSignal = field => field.includes('fallback') || ['rerouted','modelsubstituted','modelrewritten','failover','failoverused','usedfailover','usedbackup','modeldowngraded','downgraded','autofailover'].includes(field);
const invalidReport = source => ({ source, unverified: true });

function inspectModel(value, expected, state, path = '', depth = 0) {
  if (!value || typeof value !== 'object') return null;
  if (depth > 12) return invalidReport('routing_depth');
  for (const [key, item] of Object.entries(value)) {
    const field = normalizedField(key);
    const source = path + key;
    if (routingSignal(field) && !noFallback(item)) {
      return { source, reason: 'the provider signalled fallback routing' };
    }
    if (MODEL_KEYS.has(field)) {
      if (typeof item !== 'string' || !item.trim()) return invalidReport(source);
      if (item !== expected) return { source, actual: item.slice(0, 160) };
      if (source === 'model' || source === 'response.model') state.matched = true;
    } else if (ROUTE_KEYS.has(field) || Array.isArray(value)) {
      const conflict = inspectModel(item, expected, state, source + '.', depth + 1);
      if (conflict) return conflict;
    }
  }
  return null;
}

function fallbackHeaderReason(res, expected) {
  for (const [name, value] of res.headers) {
    const field = normalizedField(name.replace(/^(?:x-)?(?:openai-|litellm-|llm-|gateway-|openrouter-)?/i, ''));
    const source = 'header:' + name;
    if (routingSignal(field) && !noFallback(value)) {
      return { source, reason: 'the provider sent a fallback header' };
    }
    if (MODEL_KEYS.has(field) && value !== expected) return { source, actual: value.slice(0, 160) };
  }
  return null;
}

// JSON.parse keeps only the last duplicate. Reject ambiguous objects before
// passing the original wire bytes to a client with a different parser.
function parseStrictJson(text) {
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const parents = [];
    for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
      if (token === '{') parents.push(new Set());
      else if (token === '}') parents.pop();
      else if (token.endsWith(':')) {
        const key = JSON.parse(token.slice(0, -1));
        const keys = parents.at(-1);
        if (keys.has(key)) return null;
        keys.add(key);
      }
    }
    return parsed;
  } catch {
    return null;
  }
}

function checkJsonResponse(buf, expected, requireModel, stats) {
  let payload;
  try {
    payload = parseStrictJson(new TextDecoder('utf-8', { fatal: true }).decode(buf));
  } catch {}
  if (!payload) return invalidReport('invalid_json');
  const state = {};
  const conflict = inspectModel(payload, expected, state);
  if (conflict) return conflict;
  if (payload.model === expected) stats.reportedModel = payload.model;
  else if (requireModel) return invalidReport('response_body');
  recordUsage(stats, payload.usage);
  return null;
}

async function readLimited(res, limit) {
  const parts = [];
  let size = 0;
  for await (const chunk of res.body || []) {
    size += chunk.length;
    if (size > limit) return null;
    parts.push(chunk);
  }
  return Buffer.concat(parts, size);
}

function fallbackBlockMessage(modeName, expectedModel, detail) {
  const reason = detail.reason || (detail.unverified ? 'missing or invalid model evidence' : 'reported ' + JSON.stringify(detail.actual));
  return 'Blocked reply from ' + modeName + '. Expected ' + JSON.stringify(expectedModel) + ', ' + reason + ' (' + detail.source + ').';
}


function applyFallbackStats(stats, detail, message, mode) {
  stats.evidenceSource = detail.source;
  if (!detail.unverified) {
    holdEndpoint(mode, stats);
    if (holds.has(routeId(mode))) {
      const original = holds.get(routeId(mode));
      logEvent({event:'provider_conflict_while_held', mode:mode.name, id:stats.id,
        originalIncident:original.id, actualModel:detail.actual || null, source:detail.source || null});
    }
  }
  stats.outcome = 'model_fallback_blocked';
  stats.policyRule = detail?.unverified ? 'model_unverified' : 'model_fallback';
  stats.policyCode = 'model_fallback_blocked';
  stats.reportedModel = detail?.actual || undefined;
  stats.blockedBy = detail?.actual || undefined;
  stats.blockReason = message;
  recordStatus(stats, 'fallback_blocked');
}

function logFallbackBlocked(stats, modeName, expectedModel, detail, message, extra = {}) {
  logEvent({
    id: stats.id,
    event: 'model_fallback_blocked',
    mode: modeName,
    requestedModel: stats.model || '',
    expectedModel: stats.upstreamModel || expectedModel || '',
    rule: stats.policyRule,
    actualModel: detail?.actual || null,
    source: detail?.source || null,
    path: stats.path,
    message,
    ...extra,
  });
}

// Public mode info (names, URLs, models, non-secret policy only; bearer tokens
// are NEVER exposed). Logged-in/dashboard clients only learn whether a token
// exists via hasToken.
const inFlight = new Set();
function publicModeInfo() {
  const active = defaultMode();
  const modes = cfg.upstreams.map((u) => ({
    name: u.name,
    baseUrl: u.baseUrl,
    model: u.model || null,
    allowedModels: u.allowedModels?.length ? u.allowedModels : null,
    blockedModels: effectiveBlockedModels(u),
    ownBlockedModels: u.blockedModels?.length ? u.blockedModels : [],
    modelAliases: u.modelAliases && Object.keys(u.modelAliases).length ? { ...u.modelAliases } : null,
    headerNames: u.headers ? Object.keys(u.headers) : [],
    hasToken: !!u.bearerToken,
    active: u.name === active.name,
    hold: holds.get(routeId(u)) || null,
  }));
  return {
    version: '3.2.0',
    inFlight: inFlight.size,
    integrity: {
      enabled: cfg.blockModelFallback, requireModel: cfg.requireResponseModel,
      fullStream: cfg.inspectFullStream, rewrites: cfg.allowModelRewrites,
      directOnly: cfg.directOpenAIOnly, direct: isDirect(active),
      followActive: cfg.followActiveProvider === true,
      quarantine:cfg.quarantineOnConflict, holdsSaved,
      maxStreamEvents:cfg.maxStreamEvents,
    },
    mode: active.name,
    model: active.model || null,
    activeUpstream: active.name,
    upstream: active.baseUrl,
    configSource: cfg.configSource || null,
    globalBlockedModels: [...(cfg.globalBlockedModels || [])],
    codex: {
      enabled: codexSyncEnabled(),
      configPath: codexConfigPathResolved(),
      lastSync: lastCodexSync,
    },
    modes,
    upstreams: modes, // legacy alias
  };
}

// ---------------------------------------------------------------------------
// Runtime provider management (dashboard/API) + config.json persistence
// ---------------------------------------------------------------------------
function providerValidationError(message) {
  const err = new Error(message);
  err.httpStatus = 400;
  return err;
}

function modeToDisk(u) {
  const out = { name: u.name, baseUrl: u.baseUrl };
  if (u.bearerToken) out.bearerToken = u.bearerToken;
  if (u.model) out.model = u.model;
  if (u.modelAliases && Object.keys(u.modelAliases).length) out.modelAliases = { ...u.modelAliases };
  if (u.headers && Object.keys(u.headers).length) out.headers = { ...u.headers };
  if (u.blockedModels?.length) out.blockedModels = [...u.blockedModels];
  if (u.allowedModels?.length) out.allowedModels = [...u.allowedModels];
  return out;
}

function buildModeFromApi(raw, existing) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw providerValidationError('JSON object body required');
  const has = (key) => Object.prototype.hasOwnProperty.call(raw, key);
  const name = String(raw.name ?? existing?.name ?? '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(name)) {
    throw providerValidationError('Provider name must be 1-40 letters, numbers, dots, hyphens or underscores (starting with a letter or number)');
  }
  const rawBase = String(raw.baseUrl ?? existing?.baseUrl ?? '').trim();
  let parsed;
  try {
    parsed = new URL(rawBase);
  } catch {
    throw providerValidationError('Base URL must be a valid http:// or https:// URL');
  }
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || /[?#]/.test(rawBase)) {
    throw providerValidationError('Base URL must use http:// or https:// without credentials, query or fragment');
  }
  const next = { name, baseUrl: rawBase.replace(/\/+$/, '') };

  const endpointChanged = existing && existing.baseUrl !== next.baseUrl;
  if (endpointChanged && (existing.bearerToken || existing.headers)) {
    throw providerValidationError('Add a separate provider for the new URL. Saved keys and custom headers stay with their original endpoint.');
  }
  let token = existing?.bearerToken || '';
  if (raw.clearBearerToken === true) token = '';
  const tokenInput = has('bearerToken') ? raw.bearerToken : raw.apiKey;
  if (typeof tokenInput === 'string' && tokenInput.trim()) token = tokenInput.trim();
  if (token) next.bearerToken = token;

  const model = has('model') ? String(raw.model ?? '').trim() : existing?.model || '';
  if (model) next.model = model;

  const aliases = normalizeAliases(has('modelAliases') ? raw.modelAliases : existing?.modelAliases);
  if (Object.keys(aliases).length) next.modelAliases = aliases;

  const headers = normalizeUpstreamHeaders(has('headers') ? raw.headers : existing?.headers, (msg) => {
    throw providerValidationError(msg);
  });
  if (Object.keys(headers).length) next.headers = headers;

  const blocked = normalizeModelList(has('blockedModels') ? raw.blockedModels : existing?.blockedModels);
  if (blocked.length) next.blockedModels = blocked;

  const allowed = normalizeModelList(has('allowedModels') ? raw.allowedModels : existing?.allowedModels);
  if (allowed.length) next.allowedModels = allowed;

  const effectiveBlocked = normalizeModelList([...(cfg.globalBlockedModels || []), ...(next.blockedModels || [])]);
  for (const m of next.allowedModels || []) {
    const hit = findModelRule(effectiveBlocked, m);
    if (hit) throw providerValidationError(`Model "${m}" cannot be whitelisted because it is also blocked (rule: ${hit})`);
  }
  if (next.model) {
    if (next.allowedModels?.length && !next.allowedModels.includes(next.model)) throw providerValidationError('The fixed model must be in the allowed list.');
    const hit = findModelRule(effectiveBlocked, next.model);
    if (hit) throw providerValidationError(`Fixed model "${next.model}" is blocked (rule: ${hit})`);
  }
  for (const [from, to] of Object.entries(next.modelAliases || {})) {
    const hit = findModelRule(effectiveBlocked, to);
    if (hit) throw providerValidationError(`Alias "${from}" targets blocked model "${to}" (rule: ${hit})`);
  }
  return next;
}

/** Persist current runtime providers + defaultMode into config.json. */
function persistRuntimeConfig(policy = {}) {
  const filePath = cfg.configPath;
  if (!filePath) throw new Error('no config path available');
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    // Never log e.message here: JSON.parse errors can include a snippet of the
    // input, which may contain API keys. Fail closed on corrupt existing files.
    if (e.code !== 'ENOENT') {
      throw new Error(`refusing to overwrite unreadable or corrupt config.json (${e.code || e.name || 'parse_error'})`);
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {};
  const next = { ...raw, ...policy };
  if (next.host === undefined) next.host = cfg.host;
  if (next.port === undefined) next.port = cfg.port;
  if (next.blockedModels === undefined && process.env.CHATFLOWAI_GLOBAL_BLOCKED_MODELS === undefined) {
    next.blockedModels = [...(cfg.globalBlockedModels || [])];
  }
  next.defaultMode = defaultModeName;
  next.modes = cfg.upstreams.map(modeToDisk);
  delete next.upstreams;
  delete next.upstream;
  delete next.activeUpstream;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  // Write a private sibling temp file then replace config.json so a crash or
  // disk error never leaves a half-written config.
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {}
    fs.renameSync(tmpPath, filePath);
  } catch (e) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw e;
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {}
}

// ---------------------------------------------------------------------------
// Codex config.toml auto-sync
// Keeps ~/.codex/config.toml pointed at the active provider whenever the
// dashboard switches, adds, edits or deletes a provider. Also adds/updates a
// [model_providers.<name>] block + profile for every configured provider.
// Legacy provider blocks are rewritten as
// aliases to http://127.0.0.1:8787/v1 so old chats saved with those provider
// names also follow whichever provider is active in the dashboard.
// Disable with ABDO_PROXY_SYNC_CODEX=0 or "syncCodexConfig": false in config.json.
// Override the target file with ABDO_PROXY_CODEX_CONFIG or "codexConfigPath".
// ---------------------------------------------------------------------------
let lastCodexSync = null;
// These provider IDs are owned by Codex itself and CANNOT be declared under
// [model_providers.*] (Codex refuses to start with "model_providers contains
// reserved built-in provider IDs"). Never generate alias blocks for them.
const RESERVED_CODEX_PROVIDER_IDS = new Set(['openai', 'amazon-bedrock', 'amazon-bedrock-runtime', 'gcp']);
const EXTRA_LEGACY_CODEX_PROVIDERS = Array.isArray(cfg.legacyProviderNames) ? cfg.legacyProviderNames : [];

function codexConfigPathResolved() {
  const explicit = process.env.ABDO_PROXY_CODEX_CONFIG;
  if (explicit) return explicit;
  if (cfg.codexConfigPath) return cfg.codexConfigPath;
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  return path.join(home, 'config.toml');
}

function codexSyncEnabled() {
  const envFlag = String(process.env.ABDO_PROXY_SYNC_CODEX ?? '').trim().toLowerCase();
  if (envFlag === '0' || envFlag === 'false' || envFlag === 'off' || envFlag === 'no') return false;
  return (cfg.syncCodexConfig ?? cfg.configureCodex) === true;
}

function tomlString(value) {
  return '"' + String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ') + '"';
}

function tomlProviderKey(name) {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : tomlString(name);
}

function codexProviderNameFromHeader(line) {
  const m = /^\s*\[\s*model_providers\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*\]\s*(?:#.*)?$/.exec(line);
  if (!m) return null;
  if (m[1] != null) return m[1].replace(/\\(["\\])/g, '$1');
  if (m[2] != null) return m[2];
  return m[3];
}

function renderCodexProviderBlock(mode) {
  const host = cfg.host === '0.0.0.0' || cfg.host === '::' ? '127.0.0.1' : cfg.host;
  const key = tomlProviderKey(mode.name);
  return [
    `# Abdo Proxy provider mode: ${mode.name}`,
    `[model_providers.${key}]`,
    `name = ${tomlString(`${mode.name} (Abdo Proxy)`)}`,
    `base_url = ${tomlString(`http://${host}:${cfg.port}/m/${encodeURIComponent(mode.name)}/v1`)}`,
    'wire_api = "responses"',
    `experimental_bearer_token = ${tomlString(`local-${mode.name}-proxy`)}`,
    'requires_openai_auth = false',
    'supports_websockets = false',
    'request_max_retries = 5',
    'stream_max_retries = 5',
    'stream_idle_timeout_ms = 300000',
  ].join('\n');
}

function renderLegacyCodexProviderBlock(name) {
  const host = cfg.host === '0.0.0.0' || cfg.host === '::' ? '127.0.0.1' : cfg.host;
  const key = tomlProviderKey(name);
  return [
    `# Legacy Codex provider '${name}' redirected to the Abdo Proxy ACTIVE provider.`,
    `# Old chats saved with model_provider = ${tomlString(name)} now follow the dashboard selection.`,
    `[model_providers.${key}]`,
    `name = ${tomlString(`${name} (Abdo Proxy active)`)}`,
    `base_url = ${tomlString(`http://${host}:${cfg.port}/v1`)}`,
    'wire_api = "responses"',
    `experimental_bearer_token = ${tomlString(`local-${name}-proxy`)}`,
    'requires_openai_auth = false',
    'supports_websockets = false',
    'request_max_retries = 5',
    'stream_max_retries = 5',
    'stream_idle_timeout_ms = 300000',
  ].join('\n');
}

function renderCodexConfigText(existingText, active) {
  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  let text = existingText || '';
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const lines = text.length ? text.split(/\r?\n/) : [];
  while (lines.length && lines[lines.length - 1] === '') lines.pop();

  const isHeader = (ln) => /^\s*\[/.test(ln);
  let firstHeader = lines.findIndex(isHeader);
  if (firstHeader < 0) firstHeader = lines.length;

  // ---- top-level keys (before the first [table]) ----
  const top = lines.slice(0, firstHeader);
  let hasProvider = false;
  let currentModel = '';
  for (let i = 0; i < top.length; i++) {
    if (/^\s*model_provider\s*=/.test(top[i])) {
      top[i] = `model_provider = ${tomlString(active.name)}`;
      hasProvider = true;
    } else if (/^\s*model\s*=/.test(top[i])) {
      const m = /^\s*model\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/.exec(top[i]);
      if (m) currentModel = m[1] ?? m[2] ?? m[3] ?? '';
    }
  }
  if (!hasProvider) top.unshift(`model_provider = ${tomlString(active.name)}`);

  // Fixed provider model wins. Otherwise keep Codex's current model unless the
  // provider whitelist rejects it, in which case use the first allowed model.
  let targetModel = active.model || '';
  if (!targetModel && active.allowedModels?.length && !active.allowedModels.includes(currentModel)) {
    targetModel = active.allowedModels[0];
  }
  if (!targetModel && currentModel) targetModel = currentModel;
  if (targetModel) {
    let hasModel = false;
    for (let i = 0; i < top.length; i++) {
      if (/^\s*model\s*=/.test(top[i])) {
        top[i] = `model = ${tomlString(targetModel)}`;
        hasModel = true;
      }
    }
    if (!hasModel) {
      const idx = top.findIndex((ln) => /^\s*model_provider\s*=/.test(ln));
      top.splice(idx >= 0 ? idx + 1 : 0, 0, `model = ${tomlString(targetModel)}`);
    }
  }

  // ---- table sections after top-level ----
  const body = lines.slice(firstHeader);
  const headerIdxs = [];
  for (let i = 0; i < body.length; i++) if (isHeader(body[i])) headerIdxs.push(i);
  const managedNames = new Set(cfg.upstreams.map((u) => u.name));
  // Only redirect old proxy profiles or explicit aliases.
  const legacyNames = new Set(EXTRA_LEGACY_CODEX_PROVIDERS);
  const attach = headerIdxs.map((h, k) => {
    const prevHeader = k ? headerIdxs[k - 1] : -1;
    let s = h;
    while (s - 1 > prevHeader && /^\s*#/.test(body[s - 1])) s--;
    return s;
  });
  const keep = [];
  let cursor = 0;
  for (let k = 0; k < headerIdxs.length; k++) {
    const h = headerIdxs[k];
    const start = attach[k];
    const end = k + 1 < headerIdxs.length ? attach[k + 1] : body.length;
    if (start > cursor) keep.push(...body.slice(cursor, start));
    const providerName = codexProviderNameFromHeader(body[h]);
    const reservedBuiltIn = !!providerName && RESERVED_CODEX_PROVIDER_IDS.has(providerName.toLowerCase());
    const owned = body.slice(start, end).some(line => /^(?:# (?:Legacy Codex provider|Abdo Proxy)|name\s*=.*\(Abdo Proxy)/.test(line));
    if (owned && providerName && !reservedBuiltIn && !managedNames.has(providerName)) legacyNames.add(providerName);
    const remove = providerName && (managedNames.has(providerName) || legacyNames.has(providerName) || owned);
    if (!remove) keep.push(...body.slice(start, end));
    cursor = end;
  }
  if (cursor < body.length) keep.push(...body.slice(cursor));
  while (keep.length && keep[0].trim() === '') keep.shift();
  while (keep.length && keep[keep.length - 1].trim() === '') keep.pop();

  const blocks = [
    ...cfg.upstreams.filter((u) => !RESERVED_CODEX_PROVIDER_IDS.has(String(u.name).toLowerCase())).map(renderCodexProviderBlock),
    ...[...legacyNames]
      .filter((n) => !managedNames.has(n) && !RESERVED_CODEX_PROVIDER_IDS.has(String(n).toLowerCase()))
      .sort((a, b) => a.localeCompare(b))
      .map(renderLegacyCodexProviderBlock),
  ];
  const out = [...top];
  if (keep.length) {
    if (out.length && out[out.length - 1].trim() !== '') out.push('');
    out.push(...keep);
  }
  if (blocks.length) {
    if (out.length && out[out.length - 1].trim() !== '') out.push('');
    blocks.forEach((b, i) => {
      if (i) out.push('');
      out.push(...b.split('\n'));
    });
  }
  return out.join(eol) + eol;
}

function writeTextAtomicWithBackup(filePath, nextText) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  let prev = null;
  try {
    prev = fs.readFileSync(filePath, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (prev === nextText) return { changed: false, backup: null };
  let backup = null;
  if (prev != null) {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    backup = `${filePath}.bak-abdo-proxy-${stamp}`;
    let n = 1;
    while (fs.existsSync(backup)) backup = `${filePath}.bak-abdo-proxy-${stamp}-${n++}`;
    fs.copyFileSync(filePath, backup);
  }
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmpPath, nextText, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (e) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    // Fallback for Windows file locks that block rename-over-existing.
    fs.writeFileSync(filePath, nextText, { encoding: 'utf8', mode: 0o600 });
  }
  return { changed: true, backup };
}

function syncCodexProfile(dir, mode) {
  const profilePath = path.join(dir, `${mode.name}.config.toml`);
  const body = [
    `# Codex profile for Abdo Proxy (@abdelrhman0536) provider '${mode.name}': codex -p ${mode.name}`,
    `model_provider = ${tomlString(mode.name)}`,
    'model_reasoning_effort = "high"',
  ].join('\n') + '\n';
  let prev = null;
  try {
    prev = fs.readFileSync(profilePath, 'utf8');
  } catch {}
  if (prev !== null) return false; // Preserve local profile customizations.
  fs.writeFileSync(profilePath, body, { encoding: 'utf8', mode: 0o600 });
  return true;
}

function syncCodexConfig(by = 'auto') {
  const active = defaultMode();
  if (!codexSyncEnabled()) {
    lastCodexSync = { ok: true, enabled: false, provider: active.name, by, at: new Date().toISOString(), message: 'Codex sync disabled' };
    return lastCodexSync;
  }
  const target = codexConfigPathResolved();
  try {
    let existing = '';
    let exists = true;
    try {
      existing = fs.readFileSync(target, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') exists = false;
      else throw e;
    }
    const next = renderCodexConfigText(existing, active);
    const { changed, backup } = writeTextAtomicWithBackup(target, next);
    let profilesWritten = 0;
    const dir = path.dirname(target);
    for (const mode of cfg.upstreams) {
      try {
        if (syncCodexProfile(dir, mode)) profilesWritten++;
      } catch {}
    }
    lastCodexSync = {
      ok: true,
      enabled: true,
      path: target,
      provider: active.name,
      model: active.model || null,
      changed,
      created: !exists,
      backup: backup || null,
      profilesWritten,
      by,
      at: new Date().toISOString(),
    };
    if (changed) {
      logEvent({ event: 'codex_config_sync', by, provider: active.name, model: lastCodexSync.model, path: target, created: !exists });
    }
    return lastCodexSync;
  } catch (e) {
    lastCodexSync = {
      ok: false,
      enabled: true,
      path: target,
      provider: active.name,
      error: String(e?.message || e).slice(0, 300),
      by,
      at: new Date().toISOString(),
    };
    logEvent({ event: 'codex_config_sync_failed', by, provider: active.name, path: target, error: lastCodexSync.error });
    return lastCodexSync;
  }
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------
try {
  // Simple size-based rotation at startup (keep one previous log).
  const st = fs.statSync(cfg.logPath);
  if (!process.argv.includes('--status') && st.size > 5 * 1024 * 1024) fs.renameSync(cfg.logPath, `${cfg.logPath}.1`);
} catch {
  /* no existing log */
}

function logEvent(obj) {
  try {
    fs.appendFileSync(cfg.logPath, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + '\n');
  } catch {
    /* logging must never take the proxy down */
  }
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------
const nowMs = () => Number(process.hrtime.bigint()) / 1e6;
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });

function linkAbort(parent, child) {
  if (!parent) return () => {};
  if (parent.aborted) {
    child.abort(parent.reason);
    return () => {};
  }
  const onAbort = () => child.abort(parent.reason);
  parent.addEventListener('abort', onAbort, { once: true });
  return () => parent.removeEventListener('abort', onAbort);
}

function timeoutAbortError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function parseRetryAfter(value) {
  if (!value) return null;
  const v = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const d = Date.parse(v);
  if (!Number.isNaN(d)) return Math.max(0, d - Date.now());
  return null;
}

function backoffDelay(retryNumber, retryAfterHeader) {
  const ra = parseRetryAfter(retryAfterHeader);
  if (ra != null && ra > 0) return Math.min(ra, cfg.retryAfterMaxMs);
  const exp = Math.min(cfg.backoffMaxMs, cfg.backoffInitialMs * 2 ** Math.max(0, retryNumber - 1));
  const jitter = 1 + (Math.random() * 2 - 1) * cfg.backoffJitter;
  return Math.max(50, Math.round(exp * jitter));
}

function isRetryableStatus(status) {
  return status >= 500 || cfg.retryStatusSet.has(status);
}

/**
 * Inspect an error object / error body text and decide whether it describes a
 * transient overload condition worth retrying.
 */
function classifyError(err, fallbackText = '') {
  const code = String(err?.code ?? '').toLowerCase();
  const type = String(err?.type ?? '').toLowerCase();
  const msg = String(err?.message ?? fallbackText ?? '').toLowerCase();
  const hay = `${code} ${type} ${msg}`;
  const hit = [...cfg.retryCodes].some((c) => hay.includes(c));
  if (hit) return { retryable: true, detail: code || type || 'transient' };
  if (/overload|rate.?limit|too many|queue.?full|temporar|try again|timed? ?out|capacity|unavailable|internal error|server error|bad gateway/.test(hay)) {
    return { retryable: true, detail: code || type || 'transient' };
  }
  if (code || type) return { retryable: false, detail: code || type };
  return { retryable: true, detail: 'unknown-error' }; // bare error event: assume transient
}

/**
 * Strict code-based check for non-2xx HTTP error bodies: only retry when the
 * gateway's error code/type is a known transient one. Free-text matching is
 * deliberately NOT used here, so a 404/400 body that happens to say
 * "try again" or "not found" can never trap the proxy in a retry loop.
 */
function isRetryableErrorCode(err) {
  const code = String(err?.code ?? '').toLowerCase();
  const type = String(err?.type ?? '').toLowerCase();
  return (!!code && cfg.retryCodes.has(code)) || (!!type && cfg.retryCodes.has(type));
}

function parseErrorBody(text) {
  try {
    const j = JSON.parse(text);
    const err = j?.error ?? j;
    return { error: err, code: String(err?.code ?? ''), type: String(err?.type ?? ''), message: String(err?.message ?? '') };
  } catch {
    return { error: null, code: '', type: '', message: String(text || '').slice(0, 300) };
  }
}

function summarizeErrorText(status, text) {
  const p = parseErrorBody(text);
  return `${status}${p.code ? `:${p.code}` : ''}`;
}

// ---------------------------------------------------------------------------
// Request / response header handling
// ---------------------------------------------------------------------------
const SKIP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'accept-encoding',
  'expect',
]);

function buildUpstreamHeaders(req, bodyLen, upstream, { decompressed = false } = {}) {
  const out = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (SKIP_REQUEST_HEADERS.has(k.toLowerCase()) || (decompressed && k.toLowerCase() === 'content-encoding')) continue;
    out[k] = Array.isArray(v) ? v.join(', ') : v;
  }
  if (upstream?.bearerToken) {
    // Upstream-specific key: Codex only needs a placeholder bearer token to
    // talk to this local proxy; the real credential is injected per upstream.
    for (const k of Object.keys(out)) if (k.toLowerCase() === 'authorization') delete out[k];
    out.authorization = `Bearer ${upstream.bearerToken}`;
  }
  // Per-provider extra headers override incoming client headers case-insensitively.
  if (upstream?.headers) {
    for (const [name, value] of Object.entries(upstream.headers)) {
      for (const k of Object.keys(out)) if (k.toLowerCase() === name.toLowerCase()) delete out[k];
      out[name] = value;
    }
  }
  if (decompressed) {
    for (const key of Object.keys(out)) {
      if (/^(content-encoding|content-length|content-md5|content-digest|repr-digest|digest)$/i.test(key)) delete out[key];
    }
  }
  if (bodyLen > 0 && !out['content-type'] && !out['Content-Type']) out['content-type'] = 'application/json';
  return out;
}

function buildTargetUrl(reqUrl, upstream) {
  const qIdx = reqUrl.indexOf('?');
  let p = qIdx >= 0 ? reqUrl.slice(0, qIdx) : reqUrl;
  const q = qIdx >= 0 ? reqUrl.slice(qIdx) : '';
  const base = upstream.baseUrl;
  // Codex targets http://127.0.0.1:8787/v1/responses; upstream already ends in /v1.
  if (/\/v1$/.test(base) && (p === '/v1' || p.startsWith('/v1/'))) {
    p = p.slice(3) || '/';
  }
  return `${base}${p.startsWith('/') ? '' : '/'}${p}${q}`;
}

/**
 * Rewrite the top-level "model" field of a JSON request body to the mode's
 * configured model. Returns {buf, model} on success, or null when the body is
 * not JSON / carries no string model (body is then forwarded unchanged).
 */
function rewriteBodyModel(bodyBuf, model) {
  let j;
  try {
    j = JSON.parse(bodyBuf.toString('utf8'));
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object' || Array.isArray(j) || typeof j.model !== 'string') return null;
  if (j.model === model) return { buf: bodyBuf, model };
  j.model = model;
  return { buf: Buffer.from(JSON.stringify(j)), model };
}

const SSE_HEADERS_BASE = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

function sendJson(res, status, obj) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

async function readRequestBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const err = new Error('request body too large');
      err.code = 'BODY_TOO_LARGE';
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const requestCodecs = new Map([
  ['gzip', zlib.gunzip], ['x-gzip', zlib.gunzip], ['deflate', zlib.inflate],
  ['br', zlib.brotliDecompress], ['zstd', zlib.zstdDecompress],
].filter(([, decode]) => typeof decode === 'function'));

async function decodeRequestBody(body, encoding, maxBytes) {
  const codec = String(encoding ?? '').trim().toLowerCase();
  if (!codec || codec === 'identity') return { body, decompressed: false };
  const decode = requestCodecs.get(codec);
  if (!decode) throw Object.assign(new Error('unsupported content encoding'), { code: 'UNSUPPORTED_CONTENT_ENCODING' });
  try {
    const decoded = await new Promise((resolve, reject) => {
      decode(body, { maxOutputLength: maxBytes }, (err, data) => err ? reject(err) : resolve(data));
    });
    return { body: decoded, decompressed: true };
  } catch (err) {
    if (err.code === 'ERR_BUFFER_TOO_LARGE') {
      throw Object.assign(new Error('decompressed request body too large'), { code: 'BODY_TOO_LARGE' });
    }
    throw Object.assign(new Error('invalid compressed request body'), { code: 'INVALID_CONTENT_ENCODING' });
  }
}

// ---------------------------------------------------------------------------
// SSE parsing (incremental, works on decoded text)
// ---------------------------------------------------------------------------
const SSE_SEP = /\r?\n\r?\n/;

/**
 * Accumulates decoded text and yields complete raw SSE event blocks
 * (including their trailing blank line).
 */
class SseScanner {
  constructor(initial = '') {
    this.buf = initial;
  }
  /** @returns {string[]} complete raw event blocks */
  push(text) {
    this.buf += text;
    const events = [];
    for (;;) {
      const m = SSE_SEP.exec(this.buf);
      if (!m) break;
      const end = m.index + m[0].length;
      events.push(this.buf.slice(0, end));
      this.buf = this.buf.slice(end);
    }
    return events;
  }
}

function parseSseEvent(raw) {
  let type = '';
  const dataLines = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) type = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  const dataText = dataLines.join('\n');
  const json = parseStrictJson(dataText);
  if (!type && json && typeof json.type === 'string') type = json.type;
  if (dataText.trim() === '[DONE]') type = '[DONE]';
  // Chat Completions normally uses data-only SSE. Never buffer text, tool
  // calls, reasoning, or unknown payloads waiting for a Responses event name.
  if (!type || type === 'message') {
    if (json?.error) type = 'error';
    else if (Array.isArray(json?.choices)) {
      const roleOnly = json.choices.length > 0 && json.choices.every(choice => {
        const delta = choice?.delta;
        return choice?.finish_reason == null && delta && typeof delta === 'object' &&
          Object.entries(delta).every(([key, value]) =>
            key === 'role' || value == null || (key === 'content' && value === ''));
      });
      type = roleOnly ? 'chat.role' : 'chat.completion.chunk';
    } else if (dataText) type = 'data';
    else type = '';
  }
  return { type, json, dataText };
}

/**
 * Pure prelude events carry no generated content yet. Everything else
 * (deltas, *.done, completed/incomplete/failed/error) is a commit point.
 */
function isPreludeEvent(type) {
  if (!type) return true; // comment / keepalive / empty
  if (
    type === 'chat.role' ||
    type === 'response.created' ||
    type === 'response.in_progress' ||
    type === 'response.queued' ||
    type === 'response.metadata'
  ) {
    return true;
  }
  if (type.startsWith('response.') && type.endsWith('.added')) return true;
  return false;
}

const TERMINAL_TYPES = new Set(['response.completed', 'response.incomplete', 'response.failed', 'response.cancelled', 'error', '[DONE]']);


/** For terminal failure events arriving before any content, decide retry vs relay. */
function failureEventInfo(ev) {
  if (ev.type !== 'error' && ev.type !== 'response.failed') return null;
  const j = ev.json || {};
  const err = j.error && typeof j.error === 'object' ? j.error : j.response?.error || { message: j.message, code: j.code, type: j.type };
  const c = classifyError(err, ev.dataText);
  return { retryable: c.retryable, detail: c.detail || ev.type, error: err };
}

// ---------------------------------------------------------------------------
// Upstream attempt helpers
// ---------------------------------------------------------------------------
async function drainSmall(upstreamRes, limit = 16384) {
  try {
    const buf = await upstreamRes.arrayBuffer();
    return Buffer.from(buf.slice(0, limit)).toString('utf8').slice(0, limit);
  } catch {
    return '';
  }
}

function makeRequestAbort(ctx) {
  const ac = new AbortController();
  const unlink = linkAbort(ctx.clientAbort.signal, ac);
  return { ac, unlink };
}

function parseStreamFlag(method, pathname, bodyBuf) {
  if (method !== 'POST' || !bodyBuf?.length) return { isStreaming: false, model: '', isJson: false };
  try {
    const j = parseStrictJson(new TextDecoder('utf-8', { fatal: true }).decode(bodyBuf));
    const routingOverride = (obj, depth = 0) => obj && typeof obj === 'object' && Object.entries(obj).some(([k,v]) => {
      const field = normalizedField(k);
      return depth > 12 || (routingSignal(field) && !noFallback(v)) || field === 'models' ||
        (MODEL_KEYS.has(field) && v !== j.model) || (field === 'route' && !noFallback(v)) ||
        ((ROUTE_KEYS.has(field) || Array.isArray(obj) || field === 'extrabody') && routingOverride(v, depth + 1));
    });
    const fallback = j && routingOverride(j);
    return { isStreaming: j?.stream === true, model: typeof j?.model === 'string' ? j.model : '', isJson: !!j, fallback,
      historyItems: Array.isArray(j?.input) ? j.input.length : Array.isArray(j?.messages) ? j.messages.length : undefined };
  } catch {
    return { isStreaming: false, model: '', isJson: false };
  }
}

// ---------------------------------------------------------------------------
// Streaming proxy (SSE)
// ---------------------------------------------------------------------------
// A parallel request can quarantine the endpoint while this call is backing off.
function stopIfHeld(stats, mode, res) {
  if (stats.method !== 'POST' || !holds.has(routeId(mode))) {
    stats.usage = undefined;
    return false;
  }
  const code = 'provider_held';
  const message = 'Provider quarantined. Review the incident in Integrity.';
  stats.outcome = 'model_not_allowed';
  stats.policyRule = code;
  stats.error = message;
  stats.httpStatusToClient = res.headersSent ? 200 : 503;
  const payload = {type:'error',error:{type:'proxy_error',code,message}};
  if (res.headersSent) res.end('event: error\ndata: ' + JSON.stringify(payload) + '\n\n');
  else sendJson(res,503,payload);
  return true;
}

async function relayStreaming(ctx, req, res, bodyBuf) {
  const { stats, clientAbort, mode: up } = ctx;
  let clientHeadSent = false;
  let committed = false;
  let finished = false;
  let lastFailure = 'starting';
  let heartbeatTimer = null;
  let graceTimer = null;
  let attempt = 0;
  let terminalSeen = false;
  let terminalType = '';
  let bytesToClient = 0;

  const method = req.method || 'POST';

  // Check what the provider reports against the exact
  // model sent upstream before any content is released to the client.
  const expectedModel = stats.upstreamModel || up.model || stats.model;
  const guardModel = cfg.blockModelFallback !== false && method === 'POST' && !!expectedModel;
  const requireModel = guardModel && cfg.requireResponseModel !== false;

  function blockFallback(detail, phase = 'pre_commit') {
    const message = fallbackBlockMessage(up.name, expectedModel, detail);
    applyFallbackStats(stats, detail, message, up);
    if (phase === 'mid_stream') stats.outcome = 'model_fallback_blocked_mid_stream';
    logFallbackBlocked(stats, up.name, expectedModel, detail, message, { phase });
    if (!clientHeadSent && !res.headersSent) {
      stats.httpStatusToClient = 502;
      sendJson(res, 502, {
        error: {
          type: 'invalid_request_error',
          code: 'model_fallback_blocked',
          message,
          rule: detail?.unverified ? 'model_unverified' : 'model_fallback',
          mode: up.name,
          expectedModel: stats.upstreamModel || expectedModel,
          actualModel: detail?.actual || null,
          source: detail?.source || null,
        },
      });
    } else {
      stats.httpStatusToClient = 200;
      const payload = JSON.stringify({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          code: 'model_fallback_blocked',
          message,
          mode: up.name,
          expected_model: stats.upstreamModel || expectedModel,
          actual_model: detail?.actual || null,
          source: detail?.source || null,
          phase,
        },
      });
      writeClient(`event: error\ndata: ${payload}\n\n`);
      try {
        res.end();
      } catch {}
    }
    finished = true;
    cleanup();
  }

  function clientGone() {
    return clientAbort.signal.aborted || res.destroyed;
  }

  function writeClient(s) {
    if (finished || clientGone()) return;
    bytesToClient += Buffer.byteLength(s);
    try {
      res.write(s);
    } catch {
      /* handled by close event */
    }
  }

  function waitingHeartbeatEvent() {
    const comment = ': chatflowai-proxy waiting for upstream\n\n';
    if (/\/chat\/completions/.test(req.url)) return comment;
    // Codex ignores SSE comment lines for its stream_idle_timeout_ms timer, so
    // comment-only heartbeats do NOT keep the client connection alive while a
    // slow upstream is still generating headers. Send a real
    // Responses API prelude event instead; Codex accepts and ignores it once the
    // real response.created / output events arrive.
    const payload = {
      type: 'response.in_progress',
      response: {
        id: `resp_proxy_waiting_${stats.id || 'pending'}`,
        object: 'response',
        created_at: Math.floor(Date.now() / 1000),
        status: 'in_progress',
        model: expectedModel,
        output: [],
        error: null,
        incomplete_details: null,
        instructions: null,
        parallel_tool_calls: true,
        temperature: 1,
        tool_choice: 'auto',
        tools: [],
        top_p: 1,
      },
    };
    return comment + `event: response.in_progress\ndata: ${JSON.stringify(payload)}\n\n`;
  }

  function startHeartbeat() {
    if (heartbeatTimer) return;
    const emitWaiting = () => {
      if (finished || committed || clientGone()) return;
      writeClient(waitingHeartbeatEvent());
    };
    emitWaiting();
    heartbeatTimer = setInterval(emitWaiting, cfg.heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function openSseHeaders(upstreamRes) {
    if (clientHeadSent || res.headersSent) {
      clientHeadSent = true;
      return;
    }
    const headers = { ...SSE_HEADERS_BASE, 'X-ChatFlowAI-Proxy': 'chatflowai-retry-proxy' };
    const turnState = upstreamRes?.headers?.get('x-codex-turn-state');
    if (turnState) headers['x-codex-turn-state'] = turnState;
    try {
      res.writeHead(200, headers);
      res.flushHeaders?.();
      res.socket?.setNoDelay?.(true);
    } catch {
      /* client gone */
    }
    clientHeadSent = true;
    stats.tHeaders = nowMs() - stats.t0;
  }

  function enterEarlySse(reason) {
    if (clientHeadSent || committed) return;
    lastFailure = reason || lastFailure;
    openSseHeaders(null);
    writeClient(`: chatflowai-proxy queued: upstream is busy, retrying automatically (attempt ${attempt})\n\n`);
    startHeartbeat();
  }

  // If upstream is slow to answer the very first attempt, still open the
  // client SSE stream early so Codex cannot hit a first-byte timeout.
  if (cfg.earlyHeadersGraceMs > 0) {
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (!committed && !clientHeadSent && !finished) enterEarlySse('awaiting upstream response');
    }, cfg.earlyHeadersGraceMs);
    graceTimer.unref?.();
  }

  function cleanup() {
    stopHeartbeat();
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
  }

  // Make sure cleanup happens if the client goes away.
  const onClose = () => {
    if (!res.writableEnded) {
      finished = true;
      cleanup();
    }
  };
  res.on('close', onClose);

  try {
    while (!clientGone()) {
      if (stopIfHeld(stats, up, res)) return;
      attempt++;
      terminalSeen = false;
      terminalType = '';
      stats.attempts = attempt;
      stats.mode = up.name;
      stats.upstream = up.name;
      const target = buildTargetUrl(req.url, up);
      const upstreamHeaders = buildUpstreamHeaders(req, bodyBuf.length, up, { decompressed: Boolean(ctx.decompressed) });
      const tAttempt = nowMs();
      const { ac, unlink } = makeRequestAbort(ctx);
      const headerTimer = setTimeout(() => {
        ac.abort(timeoutAbortError(`header timeout after ${cfg.headerTimeoutMs}ms`, 'HEADER_TIMEOUT'));
      }, cfg.headerTimeoutMs);
      headerTimer.unref?.();

      let upstreamRes;
      try {
        upstreamRes = await fetch(target, {
          method,
          headers: upstreamHeaders,
          body: bodyBuf.length ? bodyBuf : undefined,
          signal: ac.signal,
          redirect: 'manual',
        });
      } catch (e) {
        clearTimeout(headerTimer);
        unlink();
        if (clientGone()) break;
        const code = e?.cause?.code || e?.code || e?.name || 'fetch_error';
        const msg = e?.cause?.message || e?.message || String(e);
        lastFailure = code === 'HEADER_TIMEOUT' ? msg : `network error ${code}`;
        recordStatus(stats, `ERR:${code}`);
        if (stopIfHeld(stats, up, res)) return;
        logEvent({ id: stats.id, event: 'retry', attempt, mode: up.name, model: stats.model, reason: lastFailure, detail: msg.slice(0, 160), ms: Math.round(nowMs() - tAttempt) });
        enterEarlySse(lastFailure);
        await sleep(backoffDelay(stats.retries + 1), clientAbort.signal);
        stats.retries++;
        continue;
      }
      clearTimeout(headerTimer);

      const status = upstreamRes.status;
      if (stats.headerMs == null) stats.headerMs = nowMs() - stats.t0;
      stats.lastAttemptHeaderMs = nowMs() - tAttempt;

      if (status < 200 || status >= 300) {
        const text = await drainSmall(upstreamRes);
        unlink();
        if (clientGone()) break;
        const parsed = parseErrorBody(text);
        const code = parsed.code || parsed.type || '';
        recordStatus(stats, summarizeErrorText(status, text));

        if (isRetryableStatus(status) || isRetryableErrorCode(parsed.error)) {
          const retryAfter = upstreamRes.headers.get('retry-after');
          lastFailure = summarizeErrorText(status, text) + (parsed.message ? ` "${parsed.message.slice(0, 80)}"` : '');
          if (stopIfHeld(stats, up, res)) return;
          logEvent({ id: stats.id, event: 'retry', attempt, mode: up.name, model: stats.upstreamModel || stats.model, status, code, reason: parsed.message.slice(0, 120), ms: Math.round(nowMs() - tAttempt) });
          enterEarlySse(lastFailure);
          const delay = backoffDelay(stats.retries + 1, retryAfter);
          await sleep(delay, clientAbort.signal);
          stats.retries++;
          continue;
        }

        // Non-retryable (e.g. 400/401/403/404/422) for this mode: relay it.
        logEvent({
          id: stats.id,
          event: 'upstream_error',
          mode: up.name,
          status,
          code,
          type: parsed.type || undefined,
          message: String(parsed.message || text || '').replace(/\s+/g, ' ').slice(0, 240),
          ms: Math.round(nowMs() - tAttempt),
        });
        if (!clientHeadSent && !res.headersSent) {
          const outHeaders = { 'Content-Type': upstreamRes.headers.get('content-type') || 'application/json' };
          if (upstreamRes.headers.get('retry-after')) outHeaders['retry-after'] = upstreamRes.headers.get('retry-after');
          try {
            res.writeHead(status, outHeaders);
            res.end(text);
          } catch {
            /* ignore */
          }
        } else {
          // Already committed to a 200 SSE stream; surface the upstream error
          // as a Responses-API style SSE error event.
          const payload = JSON.stringify({
            type: 'error',
            error: {
              type: 'upstream_error',
              code: code || `http_${status}`,
              message: parsed.message || `upstream returned HTTP ${status}`,
              status,
            },
          });
          writeClient(`event: error\ndata: ${payload}\n\n`);
          try {
            res.end();
          } catch {}
        }
        stats.outcome = status >= 400 ? 'upstream_error_relayed' : 'unexpected_status';
        stats.httpStatusToClient = status;
        finished = true;
        cleanup();
        return;
      }

      // ---- 2xx upstream response ----------------------------------------
      const contentType = upstreamRes.headers.get('content-type') || '';
      if (guardModel) {
        const headerFallback = fallbackHeaderReason(upstreamRes, expectedModel);
        if (headerFallback) {
          try {
            await upstreamRes.body?.cancel?.();
          } catch {}
          try {
            ac.abort();
          } catch {}
          unlink();
          blockFallback(headerFallback, 'header');
          return;
        }
      }
      if (!/text\/event-stream/i.test(contentType) || !upstreamRes.body) {
        // Upstream answered 2xx but not SSE (unexpected for stream:true).
        let buf;
        try { buf = await readLimited(upstreamRes, cfg.maxResponseBytes); }
        finally { unlink(); }
        const detail = !buf ? invalidReport('response_size_limit') : guardModel && checkJsonResponse(buf, expectedModel, requireModel, stats);
        if (detail) {
          blockFallback(detail, 'response');
          return;
        }
        const text = buf.toString('utf8');
        if (!clientHeadSent) {
          try {
            res.writeHead(status, {
              'Content-Type': contentType || 'application/json',
              'X-ChatFlowAI-Proxy': 'chatflowai-retry-proxy',
            });
            res.end(text);
          } catch {}
        } else {
          const payload = JSON.stringify({ type: 'error', error: { type: 'upstream_error', code: 'non_stream_response', message: `upstream returned non-SSE response (${contentType || 'no content-type'})` } });
          writeClient(`event: error\ndata: ${payload}\n\n`);
          try {
            res.end();
          } catch {}
        }
        stats.outcome = 'non_stream_passthrough';
        finished = true;
        cleanup();
        return;
      }

      // In full inspection mode, keep every frame private until EOF. A
      // conflicting terminal event must also invalidate earlier tool calls.
      const reader = upstreamRes.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const scanner = new SseScanner();
      const held = [];
      const holdUntilEnd = guardModel && cfg.inspectFullStream;
      const chat = /\/chat\/completions\/?(?:\?|$)/.test(req.url);
      let heldBytes = 0;
      let hasContent = false;
      let modelEvidence = false;
      let completeEnvelope = false;
      let chatChunkSeen = false;
      let responseId;
      let lastSequence;
      stats.frames = 0;
      let fingerprint;
      let retryThisAttempt = null;
      let conflict = null;
      let stallTimer;
      let firstType = '';
      const armStall = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          ac.abort(timeoutAbortError('stream stalled', 'STALL_TIMEOUT'));
        }, cfg.precommitStallTimeoutMs);
        stallTimer.unref?.();
      };
      const release = () => {
        if (!committed) {
          committed = true;
          stats.tFirstContent = nowMs() - stats.t0;
          stats.commitEvent = firstType;
          recordStatus(stats, String(status));
          stopHeartbeat();
          openSseHeaders(upstreamRes);
        }
        for (const frame of held) writeClient(frame);
        held.length = 0;
        heldBytes = 0;
      };
      armStall();
      try {
        while (!conflict && !retryThisAttempt) {
          const { value, done } = await reader.read();
          if (done) {
            decoder.decode();
            if (guardModel && scanner.buf.trim()) conflict = invalidReport('truncated_event');
            else if (guardModel && hasContent && (!terminalSeen || (holdUntilEnd && !completeEnvelope))) conflict = invalidReport('missing_terminal');
            break;
          }
          armStall();
          heldBytes += value.length;
          if (heldBytes > cfg.maxResponseBytes || scanner.buf.length > cfg.maxResponseBytes) {
            conflict = invalidReport('stream_size_limit');
            break;
          }
          const text = decoder.decode(value, { stream: true });
          for (const raw of scanner.push(text)) {
            const ev = parseSseEvent(raw);
            const doneMarker = ev.dataText.trim() === '[DONE]';
            if (guardModel) {
              if (/\r(?!\n)/.test(raw) || (ev.dataText && !doneMarker && !ev.json) ||
                  (ev.json?.type && ev.type !== ev.json.type) ||
                  (ev.type && !ev.dataText) || (terminalSeen && ev.dataText && !doneMarker)) {
                conflict = invalidReport('invalid_event');
                break;
              }
              if (ev.dataText && ++stats.frames > cfg.maxStreamEvents) {
                conflict = invalidReport('stream_event_limit');
                break;
              }
              const seq = ev.json?.sequence_number;
              if (seq !== undefined) {
                if (!Number.isSafeInteger(seq) || seq < 0 || (lastSequence !== undefined && seq <= lastSequence)) {
                  conflict = invalidReport('stream_sequence');
                  break;
                }
                lastSequence = seq;
              }
              const state = {};
              conflict = inspectModel(ev.json, expectedModel, state);
              if (conflict) break;
              // One completion must not switch identities between frames.
              const id = chat ? ev.json?.id : ev.json?.response?.id ?? ev.json?.response_id;
              const fp = ev.json?.system_fingerprint ?? ev.json?.response?.system_fingerprint;
              if ((id != null && (typeof id !== 'string' || !id || (responseId && id !== responseId))) ||
                  (fp != null && (typeof fp !== 'string' || (fingerprint != null && fp !== fingerprint)))) {
                conflict = invalidReport('inconsistent_stream_identity');
                break;
              }
              responseId ??= id;
              fingerprint ??= fp;
              const finalResponse = ['response.completed', 'response.incomplete'].includes(ev.type);
              if (finalResponse) recordUsage(stats, ev.json?.response?.usage);
              if (chat && ev.json?.usage) recordUsage(stats, ev.json.usage);
              if (chat && Array.isArray(ev.json?.choices) && ev.json.choices.length) chatChunkSeen = true;
              if ((chat && doneMarker && chatChunkSeen) || (!chat && finalResponse)) completeEnvelope = true;
              if (requireModel && ((chat && ev.json?.choices?.length && ev.json.model !== expectedModel) ||
                  (finalResponse && ev.json?.response?.model !== expectedModel))) {
                conflict = invalidReport('sse:' + ev.type);
                break;
              }
              if (state.matched) modelEvidence = true;
            }
            const failure = failureEventInfo(ev);
            if (!hasContent && failure?.retryable) {
              retryThisAttempt = { reason: 'sse ' + ev.type + ' ' + failure.detail, code: failure.detail };
              break;
            }
            if (holdUntilEnd && (failure || ev.type === 'response.cancelled')) {
              conflict = invalidReport('failed_stream');
              break;
            }
            if (!isPreludeEvent(ev.type)) {
              if (!firstType) firstType = ev.type;
              hasContent = true;
              if (requireModel && !modelEvidence && !holdUntilEnd) {
                conflict = invalidReport('sse:' + ev.type);
                break;
              }
            }
            if (TERMINAL_TYPES.has(ev.type)) {
              terminalSeen = true;
              terminalType = ev.type;
            }
            held.push(raw);
          }
          if (!conflict && !retryThisAttempt && hasContent && !holdUntilEnd) release();
        }
      } catch (e) {
        if (guardModel && (hasContent || e.code === 'ERR_ENCODING_INVALID_ENCODED_DATA')) {
          conflict = invalidReport('interrupted_stream');
        } else if (!committed && !clientGone()) {
          retryThisAttempt = { reason: 'stream error before content', code: e.code || 'stream_error' };
        }
      } finally {
        clearTimeout(stallTimer);
      }
      if (!retryThisAttempt && !conflict && hasContent && requireModel && !modelEvidence) {
        conflict = invalidReport('stream_model');
      }
      if (conflict) {
        ac.abort();
        unlink();
        if (!clientGone()) blockFallback(conflict, committed ? 'mid_stream' : 'pre_commit');
        return;
      }
      if (!retryThisAttempt && hasContent && holdUntilEnd && !clientGone()) release();


      if (retryThisAttempt) {
        try {
          await reader.cancel();
        } catch {}
        try {
          ac.abort();
        } catch {}
        unlink();
        if (clientGone()) break;
        // If upstream sent only prelude events and the stream ended (done)
        // or stalled/failed, nothing was shown to Codex: retry cleanly.
        lastFailure = retryThisAttempt.reason;
        recordStatus(stats, `${status}:${retryThisAttempt.code || 'retry'}`);
        if (stopIfHeld(stats, up, res)) return;
        logEvent({ id: stats.id, event: 'retry', attempt, mode: up.name, model: stats.upstreamModel || stats.model, status, reason: lastFailure, detail: retryThisAttempt.detail, ms: Math.round(nowMs() - tAttempt) });
        enterEarlySse(lastFailure);
        await sleep(backoffDelay(stats.retries + 1), clientAbort.signal);
        stats.retries++;
        continue;
      }

      unlink();

      if (!committed) {
        // Upstream closed the SSE stream without ever sending a non-prelude
        // event (only response.created / response.in_progress etc., or nothing).
        try {
          await reader.cancel();
        } catch {}
        if (clientGone()) break;
        lastFailure = 'premature EOF before any content';
        recordStatus(stats, `${status}:empty_stream`);
        if (stopIfHeld(stats, up, res)) return;
        logEvent({ id: stats.id, event: 'retry', attempt, mode: up.name, model: stats.upstreamModel || stats.model, status, reason: lastFailure, ms: Math.round(nowMs() - tAttempt) });
        enterEarlySse(lastFailure);
        await sleep(backoffDelay(stats.retries + 1), clientAbort.signal);
        stats.retries++;
        continue;
      }

      if (modelEvidence) stats.reportedModel = expectedModel;
      // Committed stream reached EOF.
      if (terminalSeen) {
        stats.outcome = terminalType === 'response.failed' || terminalType === 'error' ? 'upstream_failed_event' : 'ok';
        stats.terminal = terminalType;
      } else {
        stats.outcome = 'mid_stream_drop_no_terminal';
      }
      stats.httpStatusToClient = 200;
      stats.bytesToClient = bytesToClient;
      try {
        res.end();
      } catch {}
      finished = true;
      cleanup();
      return;
    }
    // client gone
    stats.outcome = stats.outcome || 'client_disconnected';
  } catch (e) {
    stats.outcome = 'proxy_error';
    stats.error = String(e?.stack || e).slice(0, 500);
    if (!res.headersSent && !res.destroyed) {
      sendJson(res, 502, { error: { message: 'Abdo Proxy error', type: 'proxy_error' } });
    } else {
      try {
        res.end();
      } catch {}
    }
  } finally {
    finished = true;
    cleanup();
    res.off('close', onClose);
  }
}

// ---------------------------------------------------------------------------
// Buffered proxy (non-streaming requests, /models, etc.)
// ---------------------------------------------------------------------------
async function relayBuffered(ctx, req, res, bodyBuf) {
  const { stats, clientAbort, mode: up } = ctx;
  const method = req.method || 'GET';
  const target = buildTargetUrl(req.url, up);
  const upstreamHeaders = buildUpstreamHeaders(req, bodyBuf.length, up, { decompressed: Boolean(ctx.decompressed) });
  const expectedModel = stats.upstreamModel || up.model || stats.model;
  const guardModel = cfg.blockModelFallback !== false && method === 'POST' && !!expectedModel;
  const requireModel = guardModel && cfg.requireResponseModel !== false;
  let lastErrorText = '';

  try {
    while (!clientAbort.signal.aborted) {
      if (stopIfHeld(stats, up, res)) return;
      stats.attempts++;
      stats.mode = up.name;
      stats.upstream = up.name;
      const attempt = stats.attempts;
      const tAttempt = nowMs();
      const { ac, unlink } = makeRequestAbort(ctx);
      const headerTimer = setTimeout(
        () => ac.abort(timeoutAbortError(`header timeout after ${cfg.headerTimeoutMs}ms`, 'HEADER_TIMEOUT')),
        cfg.headerTimeoutMs
      );
      headerTimer.unref?.();

      let upstreamRes;
      try {
        upstreamRes = await fetch(target, {
          method,
          headers: upstreamHeaders,
          body: bodyBuf.length ? bodyBuf : undefined,
          signal: ac.signal,
          redirect: 'manual',
        });
      } catch (e) {
        clearTimeout(headerTimer);
        unlink();
        if (clientAbort.signal.aborted) break;
        const code = e?.cause?.code || e?.code || e?.name || 'fetch_error';
        const msg = e?.cause?.message || e?.message || String(e);
        lastErrorText = code === 'HEADER_TIMEOUT' ? msg : `network error ${code}`;
        recordStatus(stats, `ERR:${code}`);
        if (stopIfHeld(stats, up, res)) return;
        logEvent({ id: stats.id, event: 'retry', attempt, mode: up.name, model: stats.upstreamModel || stats.model, reason: lastErrorText, detail: msg.slice(0, 160), ms: Math.round(nowMs() - tAttempt) });
        await sleep(backoffDelay(stats.retries + 1), clientAbort.signal);
        stats.retries++;
        continue;
      }
      clearTimeout(headerTimer);
      if (stats.headerMs == null) stats.headerMs = nowMs() - stats.t0;
      stats.lastAttemptHeaderMs = nowMs() - tAttempt;

      if (upstreamRes.status >= 200 && upstreamRes.status < 300) {
        let buf;
        try {
          buf = await readLimited(upstreamRes, cfg.maxResponseBytes);
        } catch (e) {
          unlink();
          if (clientAbort.signal.aborted) break;
          lastErrorText = `body read error ${e?.code || e?.name || 'error'}`;
          recordStatus(stats, 'ERR:body_read');
          if (stopIfHeld(stats, up, res)) return;
          logEvent({ id: stats.id, event: 'retry', attempt, mode: up.name, model: stats.upstreamModel || stats.model, reason: lastErrorText, ms: Math.round(nowMs() - tAttempt) });
          await sleep(backoffDelay(stats.retries + 1), clientAbort.signal);
          stats.retries++;
          continue;
        }
        unlink();
        if (guardModel || !buf) {
          const detail = !buf ? invalidReport('response_size_limit') :
            fallbackHeaderReason(upstreamRes, expectedModel) || checkJsonResponse(buf, expectedModel, requireModel, stats);
          if (detail) {
            const message = fallbackBlockMessage(up.name, expectedModel, detail);
            applyFallbackStats(stats, detail, message, up);
            logFallbackBlocked(stats, up.name, expectedModel, detail, message, { phase: 'buffered' });
            stats.httpStatusToClient = 502;
            sendJson(res, 502, {
              error: {
                type: 'invalid_request_error',
                code: 'model_fallback_blocked',
                message,
                rule: detail.unverified ? 'model_unverified' : 'model_fallback',
                mode: up.name,
                expectedModel: stats.upstreamModel || expectedModel,
                actualModel: detail.actual || null,
                source: detail.source || null,
              },
            });
            return;
          }
        }
        const outHeaders = {
          'Content-Type': upstreamRes.headers.get('content-type') || 'application/json',
          'X-ChatFlowAI-Proxy': 'chatflowai-retry-proxy',
        };
        for (const h of ['x-request-id', 'x-codex-turn-state', 'retry-after']) {
          const v = upstreamRes.headers.get(h);
          if (v) outHeaders[h] = v;
        }
        try {
          res.writeHead(upstreamRes.status, outHeaders);
          res.end(buf);
        } catch {}
        recordStatus(stats, String(upstreamRes.status));
        stats.outcome = 'ok';
        stats.httpStatusToClient = upstreamRes.status;
        stats.bytesToClient = buf.length;
        return;
      }

      const text = await drainSmall(upstreamRes, 65536);
      unlink();
      if (clientAbort.signal.aborted) break;
      const parsed = parseErrorBody(text);
      if (isRetryableStatus(upstreamRes.status) || isRetryableErrorCode(parsed.error)) {
        lastErrorText = summarizeErrorText(upstreamRes.status, text);
        recordStatus(stats, lastErrorText);
        if (stopIfHeld(stats, up, res)) return;
        logEvent({ id: stats.id, event: 'retry', attempt, mode: up.name, model: stats.upstreamModel || stats.model, status: upstreamRes.status, reason: lastErrorText, ms: Math.round(nowMs() - tAttempt) });
        await sleep(backoffDelay(stats.retries + 1, upstreamRes.headers.get('retry-after')), clientAbort.signal);
        stats.retries++;
        continue;
      }

      recordStatus(stats, String(upstreamRes.status));
      // Non-retryable error for the selected mode: relay untouched.
      logEvent({
        id: stats.id,
        event: 'upstream_error',
        mode: up.name,
        status: upstreamRes.status,
        code: parsed.code || parsed.type || undefined,
        type: parsed.type || undefined,
        message: String(parsed.message || text || '').replace(/\s+/g, ' ').slice(0, 240),
        ms: Math.round(nowMs() - tAttempt),
      });
      try {
        res.writeHead(upstreamRes.status, {
          'Content-Type': upstreamRes.headers.get('content-type') || 'application/json',
          'X-ChatFlowAI-Proxy': 'chatflowai-retry-proxy',
        });
        res.end(text);
      } catch {}
      stats.outcome = 'upstream_error_relayed';
      stats.httpStatusToClient = upstreamRes.status;
      return;
    }
    stats.outcome = stats.outcome || 'client_disconnected';
  } catch (e) {
    stats.outcome = 'proxy_error';
    stats.error = String(e?.stack || e).slice(0, 500);
    sendJson(res, 502, { error: { message: 'Abdo Proxy error', type: 'proxy_error' } });
  }
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
const counters = {
  startedAt: new Date().toISOString(),
  requests: 0,
  ok: 0,
  retriedRequests: 0,
  retriesTotal: 0,
  errors: 0,
};
let lastSummary = null;

// Keep per-request memory bounded even during prolonged outages.
function recordStatus(stats, status) {
  if (stats.statuses.length >= 128) stats.statuses.shift();
  stats.statuses.push(status);
}

function compactSummary(stats) {
  return {
    id: stats.id,
    ts: new Date().toISOString(),
    method: stats.method,
    path: stats.path,
    model: stats.model || undefined,
    upstreamModel: stats.upstreamModel || undefined,
    mode: stats.mode || undefined,
    upstream: stats.upstream || undefined,
    requestedMode: stats.requestedMode || undefined,
    stream: stats.stream,
    requestEncoding: stats.requestEncoding,
    requestBytes: stats.requestBytes,
    historyItems: stats.historyItems,
    outcome: stats.outcome || 'unknown',
    attempts: stats.attempts,
    retries: stats.retries,
    statuses: stats.statuses,
    httpStatusToClient: stats.httpStatusToClient,
    headerMs: stats.headerMs != null ? Math.round(stats.headerMs) : undefined,
    lastAttemptHeaderMs: stats.lastAttemptHeaderMs != null ? Math.round(stats.lastAttemptHeaderMs) : undefined,
    clientHeadersMs: stats.tHeaders != null ? Math.round(stats.tHeaders) : undefined,
    commitEvent: stats.commitEvent,
    firstContentMs: stats.tFirstContent != null ? Math.round(stats.tFirstContent) : undefined,
    totalMs: Math.round(nowMs() - stats.t0),
    bytesToClient: stats.bytesToClient,
    terminal: stats.terminal,
    error: stats.error,
    reportedModel: stats.reportedModel,
    inspection: stats.inspection,
    evidenceSource: stats.evidenceSource,
    frames: stats.frames,
    usage: ['ok','non_stream_passthrough'].includes(stats.outcome) ? stats.usage : undefined,
    policyRule: stats.policyRule,
    policyCode: stats.policyCode,
    blockedBy: stats.blockedBy,
    blockReason: stats.blockReason,
  };
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (!isAllowedRequestHost(req)) {
    sendJson(res, 403, { error: { type: 'invalid_request_error', message: 'forbidden Host header; open the proxy via 127.0.0.1 or localhost' } });
    return;
  }

  // Local-only endpoints: never forwarded upstream.
  if (req.method === 'GET' && urlPath === '/favicon.ico') {
    res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
    res.end();
    return;
  }
  if (req.method === 'GET' && urlPath === '/') {
    const info = publicModeInfo();
    sendJson(res, 200, {
      ok: true,
      name: 'chatflowai-proxy',
      ...info,
      health: '/__chatflowai/health',
      modeControl: '/__chatflowai/mode',
      dashboard: `http://127.0.0.1:${process.env.CHATFLOWAI_DASHBOARD_PORT || 8788}`,
      baseUrl: 'http://127.0.0.1:' + cfg.port + '/v1',
    });
    return;
  }

  if (urlPath === '/__chatflowai/health' || urlPath === '/__chatflowai/status') {
    sendJson(res, 200, {
      ok: true,
      name: 'chatflowai-proxy',
      ...publicModeInfo(),
      port: cfg.port,
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      counters,
      last: lastSummary,
    });
    return;
  }

  // Local-only Windows settings used by the dashboard Settings panel:
  // GET  /__chatflowai/settings             -> startup + shortcut status
  // POST /__chatflowai/settings             -> {"startup":true|false} and/or {"createShortcuts":true}
  if (urlPath === '/__chatflowai/settings') {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendJson(res, 200, { ok: true, ...getPlatformSettingsInfo() });
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'GET, POST', 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
      return;
    }
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) {
      sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
      return;
    }
    let body;
    try {
      body = await readRequestBody(req, 4096);
    } catch (e) {
      sendJson(res, e.code === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: 'could not read request body' });
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(body.toString('utf8'));
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendJson(res, 400, { ok: false, error: 'JSON object body required' });
      return;
    }
    const hasOwn = (key) => Object.prototype.hasOwnProperty.call(parsed, key);
    if (hasOwn('resumeProvider')) {
      const mode = getMode(parsed.resumeProvider);
      const route = mode && routeId(mode);
      const hold = holds.get(route);
      if (!hold || hold.id !== parsed.incident || Object.keys(parsed).length !== 2) {
        sendJson(res, 409, {ok:false,error:'Incident changed. Refresh and review the current hold.'});
        return;
      }
      holds.delete(route);
      if (!saveHolds()) {
        holds.set(route,hold);
        sendJson(res, 500, {ok:false,error:'Cannot persist the change. Provider remains quarantined.'});
        return;
      }
      holdsSaved = true;
      logEvent({event:'provider_resumed',mode:mode.name,id:hold.id});
      sendJson(res,200,{ok:true});
      return;
    }
    // Dashboard controls can tighten the policy only. Relax it explicitly
    // in the local configuration after reviewing the trust implications.
    if (hasOwn('directOpenAIOnly')) {
      if (parsed.directOpenAIOnly !== true || Object.keys(parsed).length !== 1) {
        sendJson(res, 400, { ok: false, error: 'Only enabling the direct-only lock is supported here.' });
        return;
      }
      if (inFlight.size) {
        sendJson(res, 409, { ok: false, error: 'Finish or cancel active requests before locking the route.' });
        return;
      }
      if (!cfg.configSource?.startsWith('file:')) {
        sendJson(res, 409, { ok: false, error: 'Save providers in a local configuration file before enabling this lock.' });
        return;
      }
      const policy = { ...exactPolicy(), directOpenAIOnly: true };
      try { persistRuntimeConfig(policy); }
      catch {
        sendJson(res, 500, { ok: false, error: 'Unable to save the lock. Check local configuration permissions.' });
        return;
      }
      Object.assign(cfg, policy);
      logEvent({ event: 'direct_only_enabled' });
      sendJson(res, 200, { ok: true, integrity: publicModeInfo().integrity });
      return;
    }
    const hasStartup = hasOwn('startup');
    const hasShortcuts = hasOwn('createShortcuts');
    if (hasStartup && typeof parsed.startup !== 'boolean') {
      sendJson(res, 400, { ok: false, error: 'startup must be true or false' });
      return;
    }
    if (hasShortcuts && typeof parsed.createShortcuts !== 'boolean') {
      sendJson(res, 400, { ok: false, error: 'createShortcuts must be true or false' });
      return;
    }
    const createShortcuts = parsed.createShortcuts === true;
    if (!hasStartup && !createShortcuts) {
      sendJson(res, 400, { ok: false, error: 'nothing to update: send {"startup":true|false} and/or {"createShortcuts":true}' });
      return;
    }
    try {
      if (hasStartup) setStartupEnabled(parsed.startup);
      if (createShortcuts) createShortcutFiles();
    } catch (e) {
      logEvent({
        event: 'settings_update_failed',
        action: hasStartup && createShortcuts ? 'startup+shortcuts' : hasStartup ? 'startup' : 'shortcuts',
        error: String(e?.message || e).slice(0, 200),
      });
      sendJson(res, e.httpStatus || 500, { ok: false, error: String(e?.message || 'could not update Windows settings') });
      return;
    }
    logEvent({
      event: 'settings_updated',
      startup: hasStartup ? parsed.startup : undefined,
      shortcutsCreated: createShortcuts || undefined,
      by: 'local-api',
    });
    sendJson(res, 200, {
      ok: true,
      changed: {
        ...(hasStartup ? { startup: parsed.startup } : {}),
        ...(createShortcuts ? { shortcuts: true } : {}),
      },
      ...getPlatformSettingsInfo(),
    });
    return;
  }

  // Local-only mode control:
  // GET  /__chatflowai/mode                 -> {ok, mode, model, modes:[...]}
  // POST /__chatflowai/mode {"name":"..."}  -> switch default mode for NEW /v1/* requests
  // (/__chatflowai/upstream and /__chatflowai/modes are aliases)
  if (urlPath === '/__chatflowai/mode' || urlPath === '/__chatflowai/modes' || urlPath === '/__chatflowai/upstream' || urlPath === '/__chatflowai/upstreams') {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendJson(res, 200, { ok: true, ...publicModeInfo() });
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'GET, POST', 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
      return;
    }
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) {
      sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
      return;
    }
    let body;
    try {
      body = await readRequestBody(req, 4096);
    } catch (e) {
      sendJson(res, e.code === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: 'could not read request body' });
      return;
    }
    let name = '';
    try {
      name = String(JSON.parse(body.toString('utf8'))?.name || '');
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
      return;
    }
    const target = getMode(name);
    if (!target) {
      sendJson(res, 400, { ok: false, error: 'unknown mode', modes: cfg.upstreams.map((u) => u.name) });
      return;
    }
    const from = defaultModeName;
    const prevDefault = defaultModeName;
    const prevUpstream = cfg.upstream;
    defaultModeName = target.name;
    cfg.upstream = target.baseUrl;
    try {
      persistRuntimeConfig();
    } catch (e) {
      defaultModeName = prevDefault;
      cfg.upstream = prevUpstream;
      logEvent({ event: 'mode_switch_failed', from, to: target.name, error: String(e?.message || e).slice(0, 200) });
      sendJson(res, 500, { ok: false, error: 'could not persist active provider: ' + String(e?.message || e) });
      return;
    }
    if (from !== target.name) logEvent({ event: 'mode_switch', from, to: target.name, by: 'local-api' });
    const codexSync = syncCodexConfig('mode-switch');
    sendJson(res, 200, { ok: true, ...publicModeInfo(), codexSync });
    return;
  }

  // Manual Codex config.toml resync:
  // GET  /__chatflowai/sync-codex  -> last Codex sync status
  // POST /__chatflowai/sync-codex  -> rewrite Codex config.toml for the active provider now
  if (urlPath === '/__chatflowai/sync-codex' || urlPath === '/__chatflowai/codex') {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendJson(res, 200, { ok: true, codex: { enabled: codexSyncEnabled(), configPath: codexConfigPathResolved(), lastSync: lastCodexSync } });
      return;
    }
    if (req.method === 'POST') {
      const codexSync = syncCodexConfig('manual-sync');
      sendJson(res, codexSync.ok ? 200 : 500, { ok: codexSync.ok, codexSync, ...publicModeInfo() });
      return;
    }
    res.writeHead(405, { Allow: 'GET, POST', 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
    return;
  }

  // Local-only provider management API (used by the dashboard):
  // GET    /__chatflowai/providers          -> list providers (never tokens)
  // POST   /__chatflowai/providers          -> add or update a provider (+ whitelist/blocklist)
  // DELETE /__chatflowai/providers/<name>   -> remove a provider (not the last one)
  if (urlPath === '/__chatflowai/providers' || urlPath.startsWith('/__chatflowai/providers/')) {
    const sub = urlPath === '/__chatflowai/providers' ? '' : urlPath.slice('/__chatflowai/providers/'.length);
    if (req.method === 'GET' && !sub) {
      sendJson(res, 200, { ok: true, ...publicModeInfo() });
      return;
    }
    if (req.method === 'POST' && !sub) {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.includes('application/json')) {
        sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
        return;
      }
      let body;
      try {
        body = await readRequestBody(req, 64 * 1024);
      } catch (e) {
        sendJson(res, e.code === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: 'could not read request body' });
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
        return;
      }
      const candidateName = String(parsed?.name ?? '').trim();
      const existing = candidateName ? getMode(candidateName) : null;
      let next;
      try {
        next = buildModeFromApi(parsed, existing);
      } catch (e) {
        if (e.httpStatus === 400) {
          sendJson(res, 400, { ok: false, error: e.message });
          return;
        }
        throw e;
      }
      const prevUpstreams = cfg.upstreams;
      const prevDefault = defaultModeName;
      const prevUpstream = cfg.upstream;
      const idx = prevUpstreams.findIndex((u) => u.name === next.name);
      cfg.upstreams = idx >= 0 ? prevUpstreams.map((u, i) => (i === idx ? next : u)) : [...prevUpstreams, next];
      const makeActive = parsed?.setActive === true || !getMode(defaultModeName);
      if (makeActive) {
        defaultModeName = next.name;
        cfg.upstream = next.baseUrl;
      } else if (next.name === defaultModeName) {
        cfg.upstream = next.baseUrl;
      }
      try {
        persistRuntimeConfig();
      } catch (e) {
        cfg.upstreams = prevUpstreams;
        defaultModeName = prevDefault;
        cfg.upstream = prevUpstream;
        logEvent({ event: 'provider_save_failed', name: next.name, error: String(e?.message || e).slice(0, 200) });
        sendJson(res, 500, { ok: false, error: 'could not persist provider config: ' + String(e?.message || e) });
        return;
      }
      if (makeActive && prevDefault !== next.name) {
        logEvent({ event: 'mode_switch', from: prevDefault, to: next.name, by: 'provider-api' });
      }
      logEvent({ event: existing ? 'provider_updated' : 'provider_added', name: next.name, active: defaultModeName === next.name });
      const codexSync = syncCodexConfig(existing ? 'provider-update' : 'provider-add');
      const info = publicModeInfo();
      sendJson(res, 200, { ok: true, created: !existing, provider: info.modes.find((m) => m.name === next.name) || null, ...info, codexSync });
      return;
    }
    if (req.method === 'DELETE' && sub) {
      let providerName = '';
      try {
        providerName = decodeURIComponent(sub);
      } catch {
        providerName = '';
      }
      const existing = providerName ? getMode(providerName) : null;
      if (!existing) {
        sendJson(res, 404, { ok: false, error: 'unknown provider', modes: cfg.upstreams.map((u) => u.name) });
        return;
      }
      if (cfg.upstreams.length <= 1) {
        sendJson(res, 400, { ok: false, error: 'cannot delete the last remaining provider' });
        return;
      }
      const prevUpstreams = cfg.upstreams;
      const prevDefault = defaultModeName;
      const prevUpstream = cfg.upstream;
      cfg.upstreams = prevUpstreams.filter((u) => u.name !== providerName);
      if (defaultModeName === providerName) {
        defaultModeName = cfg.upstreams[0].name;
        cfg.upstream = cfg.upstreams[0].baseUrl;
      }
      try {
        persistRuntimeConfig();
      } catch (e) {
        cfg.upstreams = prevUpstreams;
        defaultModeName = prevDefault;
        cfg.upstream = prevUpstream;
        logEvent({ event: 'provider_delete_failed', name: providerName, error: String(e?.message || e).slice(0, 200) });
        sendJson(res, 500, { ok: false, error: 'could not persist provider config: ' + String(e?.message || e) });
        return;
      }
      if (prevDefault !== defaultModeName) {
        logEvent({ event: 'mode_switch', from: prevDefault, to: defaultModeName, by: 'provider-delete' });
      }
      logEvent({ event: 'provider_deleted', name: providerName });
      const codexSync = syncCodexConfig('provider-delete');
      sendJson(res, 200, { ok: true, removed: providerName, ...publicModeInfo(), codexSync });
      return;
    }
    res.writeHead(405, { Allow: 'GET, POST, DELETE', 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Resolve the proxy mode for this request:
  //   /m/<mode>/v1/... -> legacy/old-chat path. With followActiveProvider
  //                       enabled it is transferred to the ACTIVE
  //                       provider, so old chats saved with another provider
  //                       still use the provider selected in the dashboard.
  //   anything else    -> active/default mode
  // Set "followActiveProvider": false in config.json for strict per-mode routing.
  const followActive = cfg.followActiveProvider === true;
  let requestMode = defaultMode();
  let routeUrl = req.url || '/';
  let requestedModeName = null;
  const modeMatch = /^\/m\/([^/]+)(\/v1(?:\/.*)?)(\?.*)?$/.exec(routeUrl);
  if (modeMatch) {
    let modeName;
    try {
      modeName = decodeURIComponent(modeMatch[1]);
    } catch {
      modeName = modeMatch[1];
    }
    requestedModeName = modeName;
    const found = getMode(modeName);
    if (followActive) {
      requestMode = defaultMode();
    } else if (!found) {
      sendJson(res, 404, {
        error: {
          message: `unknown proxy mode "${modeName}"`,
          type: 'invalid_request_error',
          available: cfg.upstreams.map((u) => u.name),
        },
      });
      return;
    } else {
      requestMode = found;
    }
    routeUrl = modeMatch[2] + (modeMatch[3] || '');
    req.url = routeUrl;
  }

  // Health and management endpoints remain available while the updater drains work.
  const drain = fs.statSync(path.join(__dirname, '.update-drain'), {throwIfNoEntry:false});
  if (drain && Date.now() - drain.mtimeMs < 120_000) {
    res.setHeader('Retry-After', '5');
    sendJson(res, 503, { error: { code: 'updating', message: 'Abdo Proxy is restarting for an update. Please retry shortly.' } });
    return;
  }
  // Model discovery is read-only and does not generate a response.
  if (cfg.blockModelFallback || cfg.directOpenAIOnly) {
    const route = routeUrl.split('?')[0];
    const generation = req.method === 'POST' && /^\/(?:v1\/)?(?:responses|chat\/completions)\/?$/.test(route);
    const discovery = ['GET', 'HEAD'].includes(req.method) && /^\/(?:v1\/)?models(?:\/[a-zA-Z0-9._-]+)?\/?$/.test(route)
      && !/(?:^|\/)\.{1,2}\/?$/.test(route);
    if (!generation && !discovery) {
      sendJson(res, 400, { error: { code: 'unsupported_route', message: 'Model checks support Responses, Chat Completions and read-only model discovery.' } });
      return;
    }
  }

  const stats = {
    id: crypto.randomBytes(4).toString('hex'),
    t0: nowMs(),
    method: req.method,
    path: urlPath,
    mode: requestMode.name,
    upstream: requestMode.name,
    requestedMode: requestedModeName && requestedModeName !== requestMode.name ? requestedModeName : undefined,
    stream: false,
    model: '',
    upstreamModel: '',
    attempts: 0,
    retries: 0,
    statuses: [],
    tHeaders: null,
    headerMs: null,
    tFirstContent: null,
    bytesToClient: 0,
    outcome: null,
  };

  const clientAbort = new AbortController();
  const onResClose = () => {
    if (!res.writableEnded) clientAbort.abort();
  };
  res.on('close', onResClose);

  counters.requests++;

  try {
    inFlight.add(stats);
    let bodyBuf;
    try {
      bodyBuf = await readRequestBody(req, cfg.maxBodyBytes);
    } catch (e) {
      if (e.code === 'BODY_TOO_LARGE') {
        sendJson(res, 413, { error: { message: 'request body too large for chatflowai-proxy', type: 'invalid_request_error' } });
      } else {
        sendJson(res, 400, { error: { message: 'failed to read request body', type: 'invalid_request_error' } });
      }
      stats.outcome = 'bad_request';
      return;
    }

    let decodedRequest = { body: bodyBuf, decompressed: false };
    try {
      decodedRequest = await decodeRequestBody(bodyBuf, req.headers['content-encoding'], cfg.maxBodyBytes);
      bodyBuf = decodedRequest.body;
    } catch (e) {
      const status = e.code === 'BODY_TOO_LARGE' ? 413 : e.code === 'UNSUPPORTED_CONTENT_ENCODING' ? 415 : 400;
      sendJson(res, status, { error: { message: e.message, type: 'invalid_request_error', code: e.code || 'invalid_body' } });
      stats.outcome = 'bad_request';
      return;
    }

    const { isStreaming, model, isJson, fallback, historyItems } = parseStreamFlag(req.method, routeUrl, bodyBuf);
    stats.stream = isStreaming;
    stats.historyItems = historyItems;
    stats.model = model;
    stats.mode = requestMode.name;
    stats.upstream = requestMode.name;

    // Resolve the model that WILL actually be sent upstream (optional fixed
    // override or alias rewrite). Build the rewritten body first so policy
    // checks exactly what a real upstream request would contain.
    const hasPostBody = req.method === 'POST' && bodyBuf.length > 0;
    stats.requestEncoding = decodedRequest.decompressed ? req.headers['content-encoding'].trim().toLowerCase() : 'identity';
    stats.requestBytes = bodyBuf.length;
    const effectiveInputModel = model;
    const aliasTarget = resolveAlias(requestMode.modelAliases, effectiveInputModel);
    const targetModel = requestMode.model || aliasTarget || '';
    let outBody = bodyBuf;
    let upstreamModel = effectiveInputModel;
    if (targetModel && bodyBuf.length) {
      const rewritten = rewriteBodyModel(bodyBuf, targetModel);
      if (rewritten) {
        outBody = rewritten.buf;
        upstreamModel = rewritten.model;
      }
    }

    // Strict model policy (no silent fallback): check both what Codex asked
    // for AND what is about to be sent upstream (fixed model / alias target).
    // Rejections discard the rewritten body and send nothing upstream.
    const suspectRoute = (key, value) => {
      const field = normalizedField(key.replace(/^(?:x-)?(?:openai-|litellm-|llm-|gateway-|openrouter-)?/i, ''));
      return (routingSignal(field) && !noFallback(value)) || field === 'models' ||
        (MODEL_KEYS.has(field) && value !== upstreamModel);
    };
    const routeConflict = hasPostBody && (Object.entries({...req.headers, ...requestMode.headers}).some(([k,v]) => suspectRoute(k,v)) ||
      [...new URLSearchParams(routeUrl.split('?')[1] || '')].some(([k,v]) => suspectRoute(k,v)));
    const decision = cfg.blockModelFallback && (fallback || routeConflict) ? rejectPolicy('fallback_request') : policyForModel(requestMode, effectiveInputModel, upstreamModel, {
      hasBody: req.method === 'POST',
      hasJsonBody: isJson,
    });
    if (!decision.allowed) {
      stats.outcome = decision.outcome;
      stats.httpStatusToClient = 400;
      stats.policyRule = decision.rule;
      stats.policyCode = decision.code;
      stats.blockedBy = decision.matched || undefined;
      recordStatus(stats, '400');
      const message = modelBlockedMessage(requestMode, model, upstreamModel, decision);
      stats.blockReason = message;
      logEvent({
        id: stats.id,
        event: 'model_blocked',
        mode: requestMode.name,
        model: model || '',
        upstreamModel: upstreamModel || targetModel || '',
        rule: decision.rule,
        matched: decision.matched || undefined,
        code: decision.code,
        path: stats.path,
        message,
      });
      sendJson(res, 400, {
        error: {
          code: decision.code,
          type: 'invalid_request_error',
          message,
          rule: decision.rule,
          mode: requestMode.name,
          model: model || null,
        },
      });
      return;
    }
    stats.upstreamModel = upstreamModel;
    stats.inspection = !upstreamModel || !cfg.blockModelFallback ? 'off' :
      (isStreaming && !cfg.inspectFullStream ? 'live' : 'full');

    if (isStreaming) {
      await relayStreaming({ stats, clientAbort, mode: requestMode, decompressed: decodedRequest.decompressed }, req, res, outBody);
    } else {
      await relayBuffered({ stats, clientAbort, mode: requestMode, decompressed: decodedRequest.decompressed }, req, res, outBody);
    }
  } catch (e) {
    stats.outcome = 'unhandled_error';
    stats.error = String(e?.stack || e).slice(0, 500);
    if (!res.headersSent) sendJson(res, 500, { error: { message: 'chatflowai-proxy internal error', type: 'proxy_error' } });
    else {
      try {
        res.end();
      } catch {}
    }
  } finally {
    res.off('close', onResClose);
    inFlight.delete(stats);
    const summary = compactSummary(stats);
    lastSummary = summary;
    if (summary.outcome === 'ok' || summary.outcome === 'non_stream_passthrough') counters.ok++;
    else if (summary.outcome !== 'client_disconnected') counters.errors++;
    if (summary.retries > 0) counters.retriedRequests++;
    counters.retriesTotal += summary.retries || 0;
    logEvent({ event: 'request', ...summary });
  }
});

server.keepAliveTimeout = 75000;
server.headersTimeout = 80000;
server.requestTimeout = 0; // long-running streamed generations / retries

server.on('error', (e) => {
  logEvent({ event: 'server_error', code: e.code, message: e.message });
  console.error(`chatflowai-proxy: ${e.code || ''} ${e.message}`);
  process.exit(1);
});

if (process.argv.includes('--status')) {
  const endpoint = 'http://127.0.0.1:' + cfg.port;
  try {
    const response = await fetch(endpoint + '/__chatflowai/health', {signal:AbortSignal.timeout(2500),redirect:'error'});
    const info = await response.json();
    if (!response.ok || !info.integrity || !info.modes) throw Error();
    const policy = info.integrity;
    const strict = !!(policy.enabled && policy.requireModel && policy.fullStream && !policy.rewrites);
    const report = {online:true, version:info.version, endpoint, strict, directOnly:policy.directOnly,
      route:policy.direct ? 'direct' : 'gateway', providers:info.modes.length,
      quarantined:info.modes.filter(m=>m.hold).length, inFlight:info.inFlight,
      requests:info.counters.requests};
    if (process.argv.includes('--json')) console.log(JSON.stringify(report));
    else {
      console.log('\n  Abdo Proxy  ' + report.version + '   /   ' + endpoint + '\n');
      for (const [key,value] of Object.entries(report).slice(3)) console.log('  ' + key.padEnd(16) + value);
      console.log('');
    }
  } catch {
    console.log(process.argv.includes('--json') ? '{"online":false}' : '  Proxy unavailable at ' + endpoint);
    process.exitCode = 1;
  }
} else if (process.argv.includes('--sync-codex-only')) {
  const sync = syncCodexConfig('setup');
  if (!sync.ok) {
    console.error('Codex configuration could not be synchronized. Check the file permissions and local configuration.');
    process.exitCode = 1;
  }
} else server.listen(cfg.port, cfg.host, () => {
  const info = publicModeInfo();
  const codexSync = syncCodexConfig('startup');
  const msg = 'Abdo Proxy v3.2.0  |  http://' + cfg.host + ':' + cfg.port + '  |  ' + info.modes.length + ' local provider(s)';
  console.log(msg);
  logEvent({ event: 'start', msg, pid: process.pid, port: cfg.port, configSource: cfg.configSource || null, mode: info.mode, upstream: info.upstream, model: info.model, modes: info.modes, codexSync });
});

function shutdown(sig) {
  logEvent({ event: 'stop', signal: sig });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
