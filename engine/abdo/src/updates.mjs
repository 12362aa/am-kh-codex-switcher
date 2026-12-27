import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const RELEASE_SITE = 'https://abdo-proxy.vercel.app';
export const VERSION = '3.2.0';
const releaseKey = createPublicKey({
  key: Buffer.from('MCowBQYDK2VwAyEAHDqtmB6iLcNJFYG6CIeld1tUcqCEqg9X5QhSa/q6skc=', 'base64'),
  type: 'spki', format: 'der',
});
const VERSION_PATTERN = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/;

function newer(candidate, current) {
  const a = candidate.split('.').map(Number);
  const b = current.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

async function download(url, maxBytes, fetcher) {
  const res = await fetcher(url, {
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok || !res.body) throw new Error('The release site could not be reached.');
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) throw new Error('The release download exceeded its size limit.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, size);
}

function verifyManifest(release, publicKey) {
  const data = Buffer.from(JSON.stringify(['abdo-proxy/windows', 1, release.version, release.windowsUpdaterSha256]));
  if (typeof release.signature !== 'string' || !verify(null, data, publicKey, Buffer.from(release.signature, 'base64'))) {
    throw new Error('The release signature could not be verified.');
  }
}

export function createReleaseUpdater({ installDir, currentVersion = VERSION, fetcher = fetch, launch = launchWindowsUpdater, publicKey = releaseKey }) {
  const installed = process.platform === 'win32' &&
    ['config.json', 'start-hidden.vbs', 'start-dashboard-hidden.vbs'].every(name => {
      try { return fs.statSync(path.join(installDir, name)).isFile(); } catch { return false; }
    });
  let pendingCheck;
  let cached;
  let applying = false;
  const statusPath = path.join(installDir, 'update-status.json');
  const preference = path.join(installDir, 'auto-update.json');
  function isAutomatic() {
    if (!installed) return false;
    try { return JSON.parse(fs.readFileSync(preference, 'utf8')).whenIdle === true; } catch { return false; }
  }
  const readStatus = () => {
    if (!installed) return {};
    try {
      const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
      if (!VERSION_PATTERN.test(status.version) || !Number.isFinite(status.started)) return {};
      return {
        updatePending: status.state === 'pending' && Date.now() - status.started < 120_000,
        updateFailed: newer(status.version, currentVersion) &&
          (status.state === 'failed' || (status.state === 'pending' && Date.now() - status.started >= 120_000)),
        target: status.version,
      };
    } catch { return {}; }
  };
  const availability = async (fresh = false) => {
    if (!fresh && cached && cached.until > Date.now()) return cached.value;
    if (!pendingCheck) pendingCheck = (async () => {
      const body = await download(RELEASE_SITE + '/downloads/latest.json', 16 * 1024, fetcher);
      let release;
      try { release = JSON.parse(body.toString('utf8')); } catch {}
      if (release?.schema !== 1 || typeof release.version !== 'string' || !VERSION_PATTERN.test(release.version) ||
          typeof release.windowsUpdaterSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(release.windowsUpdaterSha256)) {
        throw new Error('The release site returned an invalid update manifest.');
      }
      verifyManifest(release, publicKey);
      cached = { until: Date.now() + 15 * 60_000, value: release };
      return release;
    })().finally(() => { pendingCheck = null; });
    return pendingCheck;
  };
  return {
    preferences() {
      return { ok: true, current: currentVersion, automatic: isAutomatic(), canInstall: installed, ...readStatus() };
    },
    setAutomatic(enabled) {
      if (!installed || typeof enabled !== 'boolean') throw new Error('Automatic installation requires a Windows installation.');
      fs.writeFileSync(preference, JSON.stringify({ whenIdle: enabled }), 'utf8');
      return this.preferences();
    },
    async check(fresh = false) {
      const status = readStatus();
      if (status.updatePending) return this.preferences();
      const release = await availability(fresh);
      return { ...this.preferences(), latest: release.version, available: newer(release.version, currentVersion) };
    },
    async installWhenIdle(isIdle) {
      if (!isAutomatic() || applying || readStatus().updatePending || !await isIdle()) return;
      const info = await this.check();
      if (!info.available || (info.updateFailed && info.target === info.latest)) return;
      return this.apply(info.latest, isIdle);
    },
    async apply(expectedVersion, isIdle) {
      if (!installed) throw new Error('Use the release website to update this installation.');
      if (applying || readStatus().updatePending) throw new Error('An update is already in progress.');
      applying = true;
      let staging;
      try {
        const release = await availability(true);
        if (release.version !== expectedVersion || !newer(release.version, currentVersion)) {
          throw new Error('The available release changed. Check again before updating.');
        }
        const url = RELEASE_SITE + '/downloads/update-abdo-proxy-' + release.version + '.ps1';
        const bytes = await download(url, 8 * 1024 * 1024, fetcher);
        if (createHash('sha256').update(bytes).digest('hex') !== release.windowsUpdaterSha256) {
          throw new Error('The updater checksum did not match. No files were installed.');
        }
        if (isIdle && (!await isIdle() || !isAutomatic())) return;
        staging = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'abdo-proxy-update-'));
        const script = path.join(staging, 'update-abdo-proxy.ps1');
        await fs.promises.writeFile(script, bytes, { flag: 'wx' });
        const status = { version: release.version, state: 'pending', started: Date.now(), automatic: Boolean(isIdle) };
        await fs.promises.writeFile(statusPath, JSON.stringify(status), 'utf8');
        try {
          await launch({ script, installDir, release });
        } catch (e) {
          await fs.promises.writeFile(statusPath, JSON.stringify({ ...status, state: 'failed' }), 'utf8').catch(() => {});
          throw e;
        }
        return { ok: true, version: release.version };
      } catch (e) {
        if (staging) {
          await fs.promises.unlink(path.join(staging, 'update-abdo-proxy.ps1')).catch(() => {});
          await fs.promises.unlink(path.join(staging, 'release.json')).catch(() => {});
          await fs.promises.rmdir(staging).catch(() => {});
        }
        throw e;
      } finally {
        applying = false;
      }
    },
  };
}

// A separate Node process survives the dashboard restart and records the
// PowerShell exit code. Only the installed module can select the signing key.
const modulePath = fileURLToPath(import.meta.url);
async function launchWindowsUpdater({ script, installDir, release }) {
  const staging = path.dirname(script);
  await fs.promises.writeFile(path.join(staging, 'release.json'), JSON.stringify(release), { flag: 'wx' });
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [modulePath, '--apply-staged', staging],
      { detached: true, stdio: 'ignore', windowsHide: true, cwd: installDir });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

async function runStaged(staging) {
  if (process.platform !== 'win32' || path.dirname(staging) !== os.tmpdir() ||
      !/^abdo-proxy-update-[a-zA-Z0-9]{6}$/.test(path.basename(staging))) throw Error('Unexpected update directory.');
  const installDir = process.cwd();
  const file = path.join(installDir, 'update-status.json');
  const status = JSON.parse(fs.readFileSync(file, 'utf8'));
  const script = path.join(staging, 'update-abdo-proxy.ps1');
  const manifest = path.join(staging, 'release.json');
  let state = 'failed';
  try {
    const release = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    verifyManifest(release, releaseKey);
    if (status.state !== 'pending' || status.version !== release.version ||
        !newer(release.version, VERSION) || release.schema !== 1) throw Error('Stale update.');
    // Allow the dashboard to acknowledge a manual installation before restart.
    await new Promise(resolve => setTimeout(resolve, 1200));
    const digest = createHash('sha256').update(fs.readFileSync(script)).digest('hex');
    if (digest !== release.windowsUpdaterSha256) throw Error('Staged updater changed.');
    const powershell = path.join(process.env.SystemRoot || 'C:\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', script, '-InstallDir', installDir, '-NoOpenBrowser', '-NoDesktopShortcut', '-NoStartMenuShortcut',
      '-DashboardUpdate', ...(status.automatic ? ['-OnlyWhenIdle'] : [])],
      { windowsHide: true, stdio: 'ignore', cwd: installDir });
    if (result.status === 0) state = 'complete';
    else if (result.status === 75) state = 'deferred';
  } finally {
    fs.writeFileSync(file, JSON.stringify({ ...status, state }), 'utf8');
    for (const entry of [script, manifest]) { try { fs.unlinkSync(entry); } catch {} }
    try { fs.rmdirSync(staging); } catch {}
  }
}

if (process.argv[1] === modulePath && process.argv[2] === '--apply-staged') {
  await runStaged(process.argv[3]);
}
