const { app, BrowserWindow, Menu, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn, fork } = require('child_process');
const http = require('http');

let mainWindow;
let serverProcess;

// v8.3.71 / v8.6.5 — tracked connector PIDs for lifecycle control (hoisted from tail).
const _connectorPids = {};

// v8.8.13 -- restore single-instance lock (was removed somewhere in the 8.x cycle).
// Prevents a second BVC from launching when shortcut is double-clicked or the installer
// re-launches on top of a running instance. Second click focuses the existing window.
{
  const _gotLock = app.requestSingleInstanceLock();
  if (!_gotLock) {
    console.log('[boot] another BVC instance is already running -- quitting this one.');
    app.quit();
    process.exit(0);
  } else {
    app.on('second-instance', () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        try { mainWindow.show(); } catch (_) {}
        try { mainWindow.focus(); } catch (_) {}
      }
    });
  }
}

// ── Vault: file-based key persistence ──────────────────────────
const { ipcMain } = require('electron');
const crypto = require('crypto');

// v8.3.116 — IPC instrumentation. Logs EVERY registration attempt + flags dupes + dumps inventory.
// Immediate-log on attach so we know this code even ran. Per-registration log so we see each handler.
try { const _pkg = require('./package.json'); console.log('[boot] main.js v' + _pkg.version + ' starting, Node.js ' + process.versions.node); } catch(_){ console.log('[boot] main.js starting, Node.js ' + process.versions.node); }
console.log('[ipc-instrument] attaching handler wrapper');
(function _instrumentIpc(){
  const _origHandle = ipcMain.handle.bind(ipcMain);
  const _registered = [];
  global._bigvikIpcRegistered = _registered;  // expose for later diagnostic
  ipcMain.handle = function(channel, listener) {
    if (_registered.includes(channel)) {
      console.warn('[ipc-dup] DUPLICATE handler for "' + channel + '" — second will throw');
    }
    _registered.push(channel);
    console.log('[ipc-reg] ' + channel + '  (total=' + _registered.length + ')');
    try {
      return _origHandle(channel, listener);
    } catch (e) {
      console.error('[ipc-register-fail] channel=' + channel + ' err=' + e.message);
      throw e;
    }
  };
  function _dumpInventory(tag) {
    const sorted = _registered.slice().sort();
    const oauthOnes = sorted.filter(c => c.startsWith('oauth:'));
    console.log('[ipc-inventory ' + tag + '] total=' + _registered.length + ' oauth=[' + oauthOnes.join(',') + ']');
  }
  try { process.nextTick(() => _dumpInventory('nextTick')); } catch(_){}
  try {
    app.whenReady().then(() => {
      _dumpInventory('whenReady');
      setTimeout(() => _dumpInventory('after-2s'), 2000);
    });
  } catch(_){}
})();


// v8.4.0 / v8.6.5 — vik-bus wrapIpcMain MUST run BEFORE plugin register(ipcMain, ...)
// so every plugin IPC is tee'd to the bus as ipc.*. Also surfaces _busMod to the
// rest of main.js for register(ipcMain, {...}) calls below.
let _busMod = null;
try {
  const _busEntry = path.join(__dirname, 'app', 'plugins', 'vik-bus.js');
  if (fs.existsSync(_busEntry)) {
    _busMod = require(_busEntry);
    if (_busMod && typeof _busMod.wrapIpcMain === 'function') {
      _busMod.wrapIpcMain(ipcMain);
    }
  }
} catch (e) { console.warn('[vik-bus] early wrap failed:', e && e.message); }

const VAULT_DIR = path.join(app.getPath('appData'), 'BigVik', 'vault');
const VAULT_FILE = path.join(VAULT_DIR, 'keys.json');

function ensureVaultDir() {
  if (!fs.existsSync(VAULT_DIR)) fs.mkdirSync(VAULT_DIR, { recursive: true });
}

function vaultRead() {
  ensureVaultDir();
  try {
    if (fs.existsSync(VAULT_FILE)) return JSON.parse(fs.readFileSync(VAULT_FILE, 'utf8'));
  } catch (e) { console.warn('[Vault] Read error:', e.message); }
  return {};
}

function vaultWrite(data) {
  ensureVaultDir();
  try {
    fs.writeFileSync(VAULT_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) { console.warn('[Vault] Write error:', e.message); }
}

// v8.3.94 — Feedback pill. Saves user notes to %APPDATA%/BigVik/vault/feedback.jsonl (one JSON per line).
// v8.3.127 — also forwards to Jacob's Telegram DM via @viksniperbot so feedback is actually seen.
//   Silent failure on network error — local save always succeeds even if Telegram is down.
function _getFeedbackTgBot()  { try { return JSON.parse(require('fs').readFileSync(require('path').join(require('electron').app.getPath('appData'), 'BigVik', 'vault', 'keys.json'), 'utf8'))._getFeedbackTgBot()  || ''; } catch(_) { return ''; } }
function _getFeedbackTgChat() { try { return JSON.parse(require('fs').readFileSync(require('path').join(require('electron').app.getPath('appData'), 'BigVik', 'vault', 'keys.json'), 'utf8'))._getFeedbackTgChat() || ''; } catch(_) { return ''; } }
function _forwardFeedbackToTelegram(entry) {
  try {
    const txt = [
      '📝 BVC Feedback  ·  v' + (entry.app_version || '?') + '  ·  ' + (entry.theme || '?') + (entry.chat_model ? '  ·  ' + entry.chat_model : ''),
      'Category: ' + (entry.category || 'other'),
      '',
      String(entry.text || '(empty)').slice(0, 1500),
      '',
      new Date(entry.time || Date.now()).toISOString()
    ].join('\n');
    const body = JSON.stringify({ chat_id: _getFeedbackTgChat(), text: txt });
    const https = require('https');
    const req = https.request({
      method: 'POST',
      hostname: 'api.telegram.org',
      path: '/bot' + _getFeedbackTgBot() + '/sendMessage',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 8000
    }, (res) => { res.on('data', () => {}); res.on('end', () => {}); });
    req.on('error', () => {});
    req.on('timeout', () => { try { req.destroy(); } catch(_){} });
    req.write(body);
    req.end();
  } catch (_) {}
}
ipcMain.handle('feedback:save', async (_, payload) => {
  try {
    const dir = path.join(app.getPath('appData'), 'BigVik', 'vault');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'feedback.jsonl');
    const entry = Object.assign({
      time: Date.now(),
      app_version: require('./package.json').version,
      user_agent: 'BigVikClaw/electron'
    }, payload || {});
    fs.appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8');
    // v8.3.127 — fire-and-forget Telegram forward (non-blocking)
    _forwardFeedbackToTelegram(entry);
    return { ok: true, file, forwarded: true };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('feedback:count', async () => {
  try {
    const file = path.join(app.getPath('appData'), 'BigVik', 'vault', 'feedback.jsonl');
    if (!fs.existsSync(file)) return { ok: true, count: 0 };
    const content = fs.readFileSync(file, 'utf8');
    return { ok: true, count: content.split('\n').filter(Boolean).length };
  } catch (e) { return { ok: false, error: e.message }; }
});

// IPC: renderer can save/load keys through the vault
ipcMain.handle('vault:save', (_, keys) => { vaultWrite(keys); return true; });
ipcMain.handle('vault:load', () => vaultRead());

// ── Viki-Shared joint ledger (cross-Viki source of truth) ─────────
// Renderer (BVC plugin SocialVikManager) hits these via window.vikShared.*
// Backed by viki-shared.js at v3-ipc root. Files live in %APPDATA%\Viki-Shared\.
// Spec: PLANS/2026-05-11_SPEC_viki-shared-folder-arc.md
// Added by fzznt-cowork-20260511T1405-951b297 on 2026-05-11.
const vikiShared = require('./viki-shared');

ipcMain.handle('viki-shared:read', (_evt, kind) => {
  try {
    if (kind === 'pipeline') return { ok: true, data: vikiShared.readPipeline() };
    if (kind === 'schedule') return { ok: true, data: vikiShared.readSchedule() };
    if (kind === 'configs')  return { ok: true, data: vikiShared.readConfigs() };
    return { ok: false, error: 'unknown kind: ' + kind };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('viki-shared:write', (_evt, kind, data, writerId) => {
  try {
    if (kind === 'pipeline') return vikiShared.writePipeline(data, writerId || 'bvc-plugin');
    if (kind === 'schedule') return vikiShared.writeSchedule(data, writerId || 'bvc-plugin');
    if (kind === 'configs')  return vikiShared.writeConfigs(data, writerId || 'bvc-plugin');
    return { ok: false, error: 'unknown kind: ' + kind };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('viki-shared:mtime', (_evt, kind) => {
  try { return { ok: true, mtime: vikiShared.getMtime(kind) }; }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('viki-shared:lastWriter', () => {
  try { return { ok: true, data: vikiShared.lastWriter() }; }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('viki-shared:seedIfEmpty', (_evt, writerId) => {
  try { return { ok: true, result: vikiShared.seedIfEmpty(writerId || 'bvc-plugin-boot') }; }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('viki-shared:getPath', () => {
  try { return { ok: true, path: vikiShared.getSharedPath() }; }
  catch (e) { return { ok: false, error: e.message }; }
});

// v1.8.7 -- owner-tagged merge writes for bi-directional sync.
ipcMain.handle('viki-shared:mergeWriteByOwner', (_evt, kind, ownerTag, ownItems, writerId) => {
  try { return vikiShared.mergeWriteByOwner(kind, ownerTag, ownItems, writerId || ownerTag); }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('viki-shared:readByOwner', (_evt, kind, ownerTag) => {
  try { return { ok: true, data: vikiShared.readByOwner(kind, ownerTag) }; }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('viki-shared:tagUntaggedItems', (_evt, kind, defaultOwner, writerId) => {
  try { return vikiShared.tagUntaggedItems(kind, defaultOwner, writerId); }
  catch (e) { return { ok: false, error: e.message }; }
});

// Boot-time seed: ensure shared folder exists + 117 are present if drop-pack
// rescue file is around. Idempotent -- skips if shared already populated.
try {
  const _seed = vikiShared.seedIfEmpty('bvc-main-boot');
  console.log('[viki-shared] boot seed:', JSON.stringify(_seed));
} catch (e) {
  console.error('[viki-shared] boot seed failed:', e.message);
}


// v8.3.25 — Task #16: Dev-unlock code flow.
// djb2-hash-based unlock, same pattern as gate.html's 1UP-XXXX-XXXX codes.
// User pastes a code in the renderer -> we hash it here and if it matches an
// entry in DEV_UNLOCK_HASHES, we write %APPDATA%/BigVik/.dev marker so next
// launch has DevTools. Hash list lives in main (not renderer) so an
// already-locked user can't extract known-good codes without DevTools — which
// is the thing being gated. Circular protection is intentional.
function _djb2(s) {
  var h = 5381;
  s = String(s || '');
  for (var i = 0; i < s.length; i++) h = ((h << 5) + h) + s.charCodeAt(i);
  return (h >>> 0);
}
// Known-good unlock codes (djb2 hashes of upper-cased code strings).
// To add a new code: hash it with djb2 then push the number here + ship.
// Default entry is for Vik Tim / FizzNetwork internal use.
// Code: "VTSD-DEV-2026" -> djb2 below (verified at runtime, user-testable).
const DEV_UNLOCK_HASHES = [
  _djb2('VTSD-DEV-2026'),
  _djb2('FIZZ-DEV-OPEN'),
  _djb2('1UP-DEV-MASTER')
];
ipcMain.handle('dev:unlock', async (_, code) => {
  try {
    const clean = String(code || '').trim().toUpperCase();
    if (!clean) return { ok: false, reason: 'empty' };
    const h = _djb2(clean);
    if (DEV_UNLOCK_HASHES.indexOf(h) === -1) {
      console.log('[DevUnlock] Rejected code (hash ' + h + ')');
      return { ok: false, reason: 'invalid' };
    }
    // Create the marker file — parent dir should already exist (vault dir)
    const markerDir = path.join(app.getPath('appData'), 'BigVik');
    if (!fs.existsSync(markerDir)) fs.mkdirSync(markerDir, { recursive: true });
    const markerFile = path.join(markerDir, '.dev');
    fs.writeFileSync(markerFile, 'unlocked:' + Date.now() + '\ncode-hash:' + h + '\n', 'utf8');
    console.log('[DevUnlock] Marker created at', markerFile);
    return { ok: true, reason: 'unlocked', requiresRelaunch: true };
  } catch (e) {
    console.warn('[DevUnlock] Error:', e.message);
    return { ok: false, reason: 'error: ' + e.message };
  }
});

// v8.6.1 / v8.6.5 — Gate resilience IPC handlers. Renderer (gate.html) calls these
// via window.vikGate.* to mirror unlock state to the vault on disk, so a localStorage
// wipe (reinstall, partition reset, user clears data) doesn't re-lock the machine.
ipcMain.handle('gate:backup-machine', async (_evt, data) => {
  try {
    const payload = {
      type: (data && data.type) || null,
      code: (data && data.code) || null,
      usedCodes: Array.isArray(data && data.usedCodes) ? data.usedCodes : [],
      savedAt: Date.now()
    };
    if (!fs.existsSync(VAULT_DIR)) fs.mkdirSync(VAULT_DIR, { recursive: true });
    const p = path.join(VAULT_DIR, 'machine-unlock.json');
    fs.writeFileSync(p, JSON.stringify(payload, null, 2), 'utf8');
    return { ok: true, savedAt: payload.savedAt };
  } catch (e) { return { ok: false, error: e && e.message }; }
});
ipcMain.handle('gate:restore-machine', async () => {
  try {
    const p = path.join(VAULT_DIR, 'machine-unlock.json');
    if (!fs.existsSync(p)) return { ok: false, reason: 'no-backup' };
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return {
      ok: true,
      type: parsed.type || null,
      code: parsed.code || null,
      usedCodes: Array.isArray(parsed.usedCodes) ? parsed.usedCodes : [],
      savedAt: parsed.savedAt || null
    };
  } catch (e) { return { ok: false, error: e && e.message }; }
});
ipcMain.handle('gate:legacy-check', async () => {
  try {
    const signals = [];
    const checks = [
      { file: 'keys.json',          label: 'keys',        nonEmpty: true },
      { file: 'oauth-tokens.json',  label: 'oauth',       nonEmpty: true },
      { file: '.dev',               label: 'dev-marker',  nonEmpty: false },
      { file: 'wallet-seed.json',   label: 'wallet',      nonEmpty: true },
      { file: 'wallet/seed.json',   label: 'wallet',      nonEmpty: true }
    ];
    for (const c of checks) {
      try {
        const p = path.join(VAULT_DIR, c.file);
        if (!fs.existsSync(p)) continue;
        if (c.nonEmpty) {
          const txt = fs.readFileSync(p, 'utf8');
          if (txt && txt.trim() && txt.trim() !== '{}' && txt.trim() !== '[]') signals.push(c.label);
        } else {
          signals.push(c.label);
        }
      } catch (_) {}
    }
    try {
      const brandsDir = path.join(VAULT_DIR, 'vik-tim', 'brands');
      if (fs.existsSync(brandsDir) && fs.readdirSync(brandsDir).length > 0) signals.push('brands');
    } catch (_) {}
    return { ok: true, isLegacy: signals.length > 0, signals };
  } catch (e) { return { ok: false, error: e && e.message }; }
});

// Diagnostic: check whether DevTools is already unlocked (marker/env/isPackaged).
ipcMain.handle('dev:status', async () => {
  try {
    const markerFile = path.join(app.getPath('appData'), 'BigVik', '.dev');
    return {
      packaged: app.isPackaged,
      envFlag: process.env.BIGVIK_DEV === '1',
      markerExists: fs.existsSync(markerFile),
      markerPath: markerFile
    };
  } catch (e) { return { error: e.message }; }
});
// Relock: remove the marker. Renderer can offer a "lock DevTools" button for testers
// who want to cleanly reverse the unlock.
ipcMain.handle('dev:relock', async () => {
  try {
    const markerFile = path.join(app.getPath('appData'), 'BigVik', '.dev');
    if (fs.existsSync(markerFile)) fs.unlinkSync(markerFile);
    return { ok: true };
  } catch (e) { return { ok: false, reason: e.message }; }
});

// v8.3.28 — Sprint 35: Viki scheduler (Windows Task Scheduler integration).
// Queued posts fire even when the app is closed. Uses schtasks.exe (builtin Windows).
//
// Flow:
//   renderer calls scheduler:register(post, fireAtIso)
//   main writes job file to %APPDATA%/BigVik/scheduler/pending/job_<uuid>.json
//   main runs `schtasks /Create /TN "BigVik_<uuid>" /TR "node <poster.js> <jobFile>" /SC ONCE /ST <time> /SD <date>`
//   at fireAt, Windows wakes the task -> poster.js reads job + creds + posts
//   poster.js moves file to done/ or failed/
//   renderer can call scheduler:list to show pending + done
const { execFile: _schedExecFile } = require('child_process');
function _schedulerDirs() {
  const base = path.join(app.getPath('appData'), 'BigVik', 'scheduler');
  const dirs = { base, pending: path.join(base, 'pending'), done: path.join(base, 'done'), failed: path.join(base, 'failed') };
  for (const k of Object.keys(dirs)) if (!fs.existsSync(dirs[k])) fs.mkdirSync(dirs[k], { recursive: true });
  return dirs;
}
function _uuid() { return Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8); }
function _posterPath() {
  // v8.3.38 — poster.js MUST live outside app.asar (raw `node` can't read asar-internal paths).
  // electron-builder now unpacks app/plugins/social-vik/scheduler/** (see package.json asarUnpack).
  // In packaged build: __dirname is .../resources/app.asar. Replace with app.asar.unpacked to read.
  const unpacked = __dirname.replace(/app\.asar([\\/]|$)/, 'app.asar.unpacked$1');
  const unpackedPath = path.join(unpacked, 'app', 'plugins', 'social-vik', 'scheduler', 'poster.js');
  if (fs.existsSync(unpackedPath)) return unpackedPath;
  // Dev / unpackaged fallback
  return path.join(__dirname, 'app', 'plugins', 'social-vik', 'scheduler', 'poster.js');
}
function _fmtScheduleTime(iso) {
  // schtasks needs /ST HH:MM and /SD MM/DD/YYYY (US format on en-US systems — adjust if user locale differs)
  const d = new Date(iso);
  const pad = n => String(n).padStart(2, '0');
  return {
    st: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
    sd: `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${d.getFullYear()}`
  };
}
ipcMain.handle('scheduler:register', async (_, post, fireAtIso) => {
  try {
    if (process.platform !== 'win32') return { ok: false, reason: 'scheduler only supports Windows in this sprint' };
    if (!post || !post.platform || !post.brandId || !post.content) return { ok: false, reason: 'missing platform/brandId/content' };
    let fireAt = new Date(fireAtIso);
    if (isNaN(fireAt.getTime())) {
      // Accept undefined/null/"now"/"immediate" -> fire immediately
      if (!fireAtIso || /^(now|immediate)$/i.test(String(fireAtIso))) fireAt = new Date();
      else return { ok: false, reason: 'bad fireAtIso — use ISO 8601 or "now"' };
    }
    // v8.3.33 — tolerance: if fireAt is in the past by more than a minute but within 23h,
    // assume the user meant TOMORROW's occurrence of that time. Standard scheduler UX.
    // (Within 30s past/future stays as rapid-fire immediate.)
    const _delta = fireAt.getTime() - Date.now();
    if (_delta < -60 * 1000 && _delta > -23 * 60 * 60 * 1000) {
      fireAt = new Date(fireAt.getTime() + 24 * 60 * 60 * 1000);
      console.log('[Scheduler] fireAt was in the past — rolled to tomorrow:', fireAt.toISOString());
    }
    const dirs = _schedulerDirs();
    const id = _uuid();
    const job = {
      id, platform: String(post.platform).toLowerCase(), brandId: post.brandId, content: post.content,
      fireAt: fireAt.toISOString(), retries: 0, created: Date.now()
    };
    const jobFile = path.join(dirs.pending, `job_${id}.json`);
    fs.writeFileSync(jobFile, JSON.stringify(job, null, 2));

    // v8.3.32 — rapid-fire: if fireAt is in the past or within 30s, spawn poster directly.
    // schtasks has minute granularity on /ST and won't run a task scheduled for "now".
    // v8.3.33 — AWAIT the poster so the tool return reflects actual delivery (was fire-and-forget, led to false-positive green checks).
    const msUntilFire = fireAt.getTime() - Date.now();
    if (msUntilFire < 30 * 1000) {
      const poster = _posterPath();
      return await new Promise((resolve) => {
        _schedExecFile('node', [poster, jobFile], { timeout: 20000 }, (err, stdout, stderr) => {
          const logs = [(stdout||'').trim(), (stderr||'').trim()].filter(Boolean).join(' | ').slice(0, 500);
          if (err) {
            console.log('[Scheduler] immediate fire FAILED:', err.message, logs);
            return resolve({ ok: false, reason: 'poster failed: ' + err.message + (logs?' ('+logs+')':''), immediate: true, id });
          }
          // Poster exits 0 on success, 1 retry, 2 permanent-fail, 3 usage. Check log/filesystem for truth.
          // But if err is null, the process exited cleanly (0). For retry/fail it would have exitCode in stdout.
          console.log('[Scheduler] immediate fire OK:', logs);
          resolve({ ok: true, id, taskName: '(immediate)', fireAt: job.fireAt, immediate: true, posterLog: logs });
        });
      });
    }

    // Otherwise: register with Windows Task Scheduler for a future one-shot
    const taskName = `BigVik_${id}`;
    const { st, sd } = _fmtScheduleTime(fireAt);
    const poster = _posterPath();
    const trCmd = `node "${poster}" "${jobFile}"`;
    const args = ['/Create', '/TN', taskName, '/TR', trCmd, '/SC', 'ONCE', '/ST', st, '/SD', sd, '/F'];
    return await new Promise((resolve) => {
      _schedExecFile('schtasks.exe', args, (err, stdout, stderr) => {
        if (err) {
          try { fs.unlinkSync(jobFile); } catch (_) {}
          return resolve({ ok: false, reason: 'schtasks failed: ' + (stderr || err.message) });
        }
        resolve({ ok: true, id, taskName, fireAt: job.fireAt, immediate: false });
      });
    });
  } catch (e) { return { ok: false, reason: e.message }; }
});
ipcMain.handle('scheduler:list', async () => {
  try {
    const dirs = _schedulerDirs();
    const load = (dir) => fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => {
      try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { return null; }
    }).filter(Boolean);
    return { ok: true, pending: load(dirs.pending), done: load(dirs.done), failed: load(dirs.failed) };
  } catch (e) { return { ok: false, reason: e.message }; }
});
// v8.3.35 — Sprint 32b: Ollama auto-detect. Probes localhost:11434 for running Ollama + lists models.
// Used for onboarding: app tells user "Ollama detected, N models available" so they can skip cloud keys.
// v8.3.59 — Task #18 — /bridge/ask endpoint for Telegram bridge (desktop backend).
// Runs the agent loop in main-process using vault OpenAI/Anthropic keys + tools.
// Accepts POST JSON { message, history, chat_id } returns { ok, reply, tool_calls, error? }.
//
// Lives outside the renderer, so Big Vik Claw can respond to DMs even when the
// window isn't actively open (as long as the app process is running).
const _httpsOut = require('https');
function _readBody(req) {
  // v8.9.15 -- honor pre-peeked body (intent hook cached it); cache on first parse too
  if (req && req._cachedBody) return Promise.resolve(req._cachedBody);
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => { buf += c; if (buf.length > 256 * 1024) { reject(new Error('body too big')); req.destroy(); } });
    req.on('end', () => {
      try {
        const parsed = buf ? JSON.parse(buf) : {};
        try { req._cachedBody = parsed; } catch (_) {}
        resolve(parsed);
      } catch (e) { reject(new Error('bad json: ' + e.message)); }
    });
    req.on('error', reject);
  });
}
function _httpsJson(opts, bodyStr) {
  return new Promise((resolve, reject) => {
    const req = _httpsOut.request(opts, (res) => {
      let buf = '';
      res.on('data', (c) => buf += c);
      res.on('end', () => {
        // v8.8.10 -- include headers so callers can honor Retry-After on 429/503
        try { resolve({ status: res.statusCode, headers: res.headers || {}, body: JSON.parse(buf) }); }
        catch (_) { resolve({ status: res.statusCode, headers: res.headers || {}, body: buf }); }
      });
    });
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}
// Fetch the OpenAI/Anthropic key from vault. Renderer stores these in localStorage
// which gets mirrored to vault via bigvik.vaultSave. Returns null if not set.
function _getLlmKey(provider) {
  try {
    const v = vaultRead();
    if (provider === 'anthropic') return v.key_anthropic || v.ANTHROPIC_API_KEY || null;
    return v.key_openai || v.OPENAI_API_KEY || null;
  } catch (_) { return null; }
}
// The Vik system prompt for the bridge. Terse — phone-friendly replies.
const _VIK_SYS_PROMPT = 'You are Vik Tim, creator-developer behind 1UP Network and FizzNetwork. Sharp, direct, no fluff. Ship daily. Signal over noise. You reply to Jacob (owner) via BigVik Claw. Concise unless he asks for depth. When he asks for something and a tool exists, CALL the tool — never narrate fake results.\n\nTOOL BIAS: when Jacob says "tell <app> X", "ask <app> X", "type in <app> X", "@<app> X", "snap <app>", "open <app>", "focus <app>", "wake <app>", "nudge <app>" (e.g. "tell claude hello", "snap claude locally", "open whatsapp", "type in cursor this") — ALWAYS use the local-buddy chain, NEVER telegram_send_to_chat:\n  1. lbuddy_list              // find the target window by process/title\n  2. lbuddy_snap { hwnd }     // snap it right half, focuses it\n  3. lbuddy_type { hwnd, text, submit: true }  // type + send (skip if user only asked to snap/open)\nThen reply with a one-liner confirming what you did. If the target app isn\'t running, say "No <app> window found — open <app> and try again." — don\'t pretend, don\'t say the bridge or plugin is missing (they\'re always loaded).\n\nOTHER TOOLS: social_post_now / social_queue / scheduler_register / brandcards / fs_read / fs_find / fs_list / web_search / crypto_* / wallet_* (simulate only). When a tool errors, surface the real error + error_class/hint if present (credit/rate/auth/offline).\n\nNEVER tell Jacob to open a URL or browser dock for a local app — use lbuddy. NEVER reach Claude via telegram_send_to_chat from a DM; Claude is a local app reachable via lbuddy_snap + lbuddy_type.';

// v8.9.104 -- build-mode system prompt. Replaces _VIK_SYS_PROMPT for /bridge/ask
// requests carrying MVC build signatures. NO chat persona, NO tool guidance --
// model's only job is to emit ###file: blocks per the OUTPUT FORMAT in the user
// message. Empty tool set in the request schema prevents function-calls.json
// hallucinations.
const _BUILD_SYS_PROMPT = 'You are a senior mobile web engineer. The user gives you a build goal. Your only job is to emit a complete, self-contained, playable mobile project as ###file: blocks per the OUTPUT FORMAT in the user message. NO tool calls. NO commentary between blocks. Just files, then DONE on its own line. Each ###file: block contains the FULL file content -- never a placeholder, never "...", never "TODO", never a stub. index.html MUST contain a complete <body> with all visible UI inline. Link siblings via explicit <link rel=stylesheet href="..."> and <script src="...">. JavaScript inline if no separate file. Touch controls only. Portrait. No external dependencies, no CDNs.';

// v8.3.60 — Tool defs for the bridge. Subset of renderer TOOLS_DEF — only Viki-relevant
// tools that make sense from a phone context. No fs_write, no execute_command (too dangerous
// remotely), no preview/image tools.
const _BRIDGE_TOOLS = [
  // SYNC_BRIDGE_TOOLS_START
  {
    "type": "function",
    "function": {
      "name": "web_search",
      "description": "Search the web for current information. Returns titles, URLs, and snippets from top results. Use for any question about recent events, facts, documentation, or anything you are unsure about.",
      "parameters": {
        "type": "object",
        "properties": {
          "query": {
            "type": "string",
            "description": "Search query — be specific for best results"
          }
        },
        "required": [
          "query"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "calculator",
      "description": "Evaluate a math expression.",
      "parameters": {
        "type": "object",
        "properties": {
          "expression": {
            "type": "string",
            "description": "e.g. (42*1.2)/3"
          }
        },
        "required": [
          "expression"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "get_current_datetime",
      "description": "Get current date and time.",
      "parameters": {
        "type": "object",
        "properties": {}
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "read_attachment",
      "description": "Read attached text file.",
      "parameters": {
        "type": "object",
        "properties": {
          "filename": {
            "type": "string"
          }
        },
        "required": [
          "filename"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "url_fetch",
      "description": "Fetch content from a URL.",
      "parameters": {
        "type": "object",
        "properties": {
          "url": {
            "type": "string"
          }
        },
        "required": [
          "url"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "fs_read",
      "description": "Read a file from the local filesystem. Use this whenever the user asks you to open, read, inspect, or review a file on their computer. Returns full file contents as text.",
      "parameters": {
        "type": "object",
        "properties": {
          "path": {
            "type": "string",
            "description": "Absolute path to the file (e.g. C:\\\\Users\\\\name\\\\file.txt)"
          }
        },
        "required": [
          "path"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "fs_write",
      "description": "Create or overwrite a file on the local filesystem. Use this whenever the user asks you to create a file, save code, write a script, generate output to disk, or make any file. Do NOT just describe the file â€” actually call this tool to write it.",
      "parameters": {
        "type": "object",
        "properties": {
          "path": {
            "type": "string",
            "description": "Absolute path for the file (e.g. C:\\\\Users\\\\name\\\\output.txt)"
          },
          "content": {
            "type": "string",
            "description": "Full text content to write to the file"
          }
        },
        "required": [
          "path",
          "content"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "fs_list",
      "description": "List all files and subfolders in a directory. Use when the user asks what files are in a folder, or when you need to explore the directory structure before reading or writing files.",
      "parameters": {
        "type": "object",
        "properties": {
          "path": {
            "type": "string",
            "description": "Directory path to list. Defaults to current working directory if omitted."
          }
        },
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "fs_search",
      "description": "Recursively search file CONTENTS under a directory. Returns matching lines with path+line. SCOPING: always pick a specific subfolder (e.g. a project dir), NEVER C:\\ or C:\\Users\\Jacob (those are huge and will timeout). Skips node_modules, .git, binaries, AppData, Windows, Program Files. Hard caps: 8s budget, 100 matches, depth 6. If you hit the timeout or need a broader scan, narrow the path first.",
      "parameters": {
        "type": "object",
        "properties": {
          "path": {
            "type": "string",
            "description": "Root directory (target a specific project, NOT the whole user folder)."
          },
          "pattern": {
            "type": "string",
            "description": "Regex or literal string. Case-insensitive by default."
          },
          "extensions": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "Optional filter e.g. [\".js\",\".md\"]"
          },
          "caseSensitive": {
            "type": "boolean",
            "description": "Default false."
          },
          "timeBudgetMs": {
            "type": "number",
            "description": "Optional time budget in ms (default 8000, max 30000)."
          }
        },
        "required": [
          "path",
          "pattern"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "fs_find",
      "description": "Recursively find FILES by NAME pattern. Returns file paths only (no contents). SCOPING: same rules as fs_search — pick a specific subfolder, not a root. Hard caps: 8s budget, 100 results, depth 6. Use this BEFORE fs_read when exact filenames are unknown.",
      "parameters": {
        "type": "object",
        "properties": {
          "path": {
            "type": "string",
            "description": "Root directory. Pick a specific folder (Desktop, a project dir). Not C:\\\\."
          },
          "pattern": {
            "type": "string",
            "description": "Regex or literal. \"\\\\.md$\" = markdown. \"resume\" = any file with resume in name."
          },
          "caseSensitive": {
            "type": "boolean",
            "description": "Default false."
          },
          "timeBudgetMs": {
            "type": "number",
            "description": "Optional ms budget (default 8000)."
          }
        },
        "required": [
          "path",
          "pattern"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "execute_command",
      "description": "Run an allowlisted shell command (node, python, npm, git, pip). Use when the user asks you to run a script, install a package, or execute code. Returns stdout, stderr, and exit code.",
      "parameters": {
        "type": "object",
        "properties": {
          "command": {
            "type": "string",
            "description": "Command name (must be on allowlist: node, python, npm, git, pip)"
          },
          "args": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "Arguments array e.g. [\"script.py\",\"--flag\"]"
          },
          "cwd": {
            "type": "string",
            "description": "Working directory for the command"
          }
        },
        "required": [
          "command"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "create_workspace",
      "description": "Create a workspace folder for this agent session. Call this at the start of any task where you will be producing files or code. Returns the agent folder path, files subfolder, and shared multi-agent folder. Always use the returned filesDir path when writing files for this session.",
      "parameters": {
        "type": "object",
        "properties": {
          "project": {
            "type": "string",
            "description": "Optional project or task name to use as the chatId folder (e.g. \"my-game\", \"refactor-api\")"
          }
        },
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "log_workspace",
      "description": "Save the current conversation log to this agent's workspace folder as chat.json. Call this when a long task is complete or when the user asks to save the session.",
      "parameters": {
        "type": "object",
        "properties": {
          "summary": {
            "type": "string",
            "description": "One-line summary of what was accomplished in this session"
          }
        },
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "list_workspaces",
      "description": "List all agent workspace folders â€” shows which models have worked, on which dates, and what chats exist. Use when the user asks to see past agent work or wants to find files a previous agent created.",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "social_generate",
      "description": "Generate social media posts using the VIK Post Engine. Produces platform-formatted content with proper tone, hashtags, and scheduling. Use when the user wants to create posts for X/Twitter, TikTok, Facebook, Telegram, or Discord.",
      "parameters": {
        "type": "object",
        "properties": {
          "topic": {
            "type": "string",
            "description": "What the content is about"
          },
          "platforms": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "Target platforms: X, TikTok, Facebook, Telegram, Discord"
          },
          "count": {
            "type": "number",
            "description": "Number of posts to generate (default 5)"
          },
          "tone": {
            "type": "string",
            "description": "Tone: VIK (sharp/direct), Promo, Casual, or Story. Default: VIK"
          },
          "timeframe": {
            "type": "number",
            "description": "Spread posts over N days (default 7)"
          },
          "extra_context": {
            "type": "string",
            "description": "Extra angles, launches, or stories to weave in"
          }
        },
        "required": [
          "topic",
          "platforms"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "social_queue",
      "description": "Add a post to the VIK WORKLOAD queue for scheduled posting. The social bot picks it up and posts at the scheduled time. Use after generating content with social_generate.",
      "parameters": {
        "type": "object",
        "properties": {
          "caption": {
            "type": "string",
            "description": "The post text/caption"
          },
          "hashtags": {
            "type": "string",
            "description": "Hashtags string"
          },
          "platform": {
            "type": "string",
            "description": "Single platform: X, TikTok, Facebook, Telegram, Discord"
          },
          "day": {
            "type": "number",
            "description": "Day number for scheduling (1=today, 2=tomorrow, etc.)"
          },
          "time": {
            "type": "string",
            "description": "Time to post in HH:MM format (default 12:00)"
          },
          "campaign": {
            "type": "boolean",
            "description": "If true, blast to all auto-platforms (X, Telegram, Discord)"
          },
          "platforms": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "For campaign mode: list of platforms"
          }
        },
        "required": [
          "caption",
          "platform"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "social_post_now",
      "description": "Post immediately to one or more platforms (X/Twitter, Telegram, Discord). Bypasses the queue and posts right now via the VIK Social Bot.",
      "parameters": {
        "type": "object",
        "properties": {
          "text": {
            "type": "string",
            "description": "The text to post"
          },
          "platforms": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "Platforms to post to: X, Telegram, Discord"
          }
        },
        "required": [
          "text"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "social_queue_list",
      "description": "Show current posts in the VIK WORKLOAD queue with their status (queued, posted, failed, retry, manual).",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "scheduler_register",
      "description": "Schedule a social post to fire at a specific time, even if the app is closed. RAPID FIRE: pass \"now\" or omit fireAtIso to post immediately. Otherwise pass an ISO 8601 timestamp. TIME TOLERANCE: interpret all times in USER LOCAL timezone (use get_current_datetime first to know the tz). If the computed time is in the past, the scheduler auto-rolls it to tomorrow at the same time — so \"schedule for 9am\" always means next 9am. Supports telegram, discord, AND twitter/X (v8.3.34 added OAuth1.0a for X). Returns {ok, id, fireAt, immediate}. Immediate posts return only after the post actually lands — if ok=true, the post went through.",
      "parameters": {
        "type": "object",
        "properties": {
          "platform": {
            "type": "string",
            "description": "Target platform: telegram, discord, or twitter"
          },
          "brandId": {
            "type": "string",
            "description": "Brand card id (e.g. \"vtsd\" or \"1up-club\"). Pass active brand if unknown."
          },
          "content": {
            "type": "string",
            "description": "The post text (keep under 280 chars for twitter)"
          },
          "fireAtIso": {
            "type": "string",
            "description": "When to fire. ISO 8601 preferred. \"now\" / omit = immediate. If in the past, auto-rolls to tomorrow."
          }
        },
        "required": [
          "platform",
          "content"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "scheduler_list",
      "description": "List all scheduled posts (pending, done, failed). Shows what posts are queued to fire via the Windows Task Scheduler.",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "scheduler_cancel",
      "description": "Cancel a scheduled post by its id. Removes both the job file and the Windows scheduled task.",
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string",
            "description": "The job id returned from scheduler_register"
          }
        },
        "required": [
          "id"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "fs_edit",
      "description": "Find and replace text inside an existing file without rewriting the whole thing. Use this for targeted code edits, config changes, or small text updates. Prefer this over fs_write when the file already exists and you only need to change specific parts.",
      "parameters": {
        "type": "object",
        "properties": {
          "path": {
            "type": "string",
            "description": "Absolute path to the file to edit"
          },
          "find": {
            "type": "string",
            "description": "Exact text to find (all occurrences will be replaced)"
          },
          "replace": {
            "type": "string",
            "description": "Text to replace it with"
          },
          "edits": {
            "type": "array",
            "description": "Optional: multiple find/replace pairs",
            "items": {
              "type": "object",
              "properties": {
                "find": {
                  "type": "string"
                },
                "replace": {
                  "type": "string"
                }
              },
              "required": [
                "find",
                "replace"
              ]
            }
          }
        },
        "required": [
          "path",
          "find",
          "replace"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "crypto_price",
      "description": "Get live cryptocurrency price from CoinGecko. Returns current USD price, 24h change, market cap.",
      "parameters": {
        "type": "object",
        "properties": {
          "symbol": {
            "type": "string",
            "description": "Crypto symbol e.g. BTC, ETH, SOL"
          }
        },
        "required": [
          "symbol"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "crypto_sentiment",
      "description": "Get market sentiment score for a cryptocurrency. Analyzes social media and news sources.",
      "parameters": {
        "type": "object",
        "properties": {
          "symbol": {
            "type": "string",
            "description": "Crypto symbol e.g. BTC, ETH"
          }
        },
        "required": [
          "symbol"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "crypto_trend",
      "description": "Analyze whether a cryptocurrency is bullish, bearish, or neutral based on technical indicators.",
      "parameters": {
        "type": "object",
        "properties": {
          "symbol": {
            "type": "string",
            "description": "Crypto symbol e.g. BTC, ETH"
          }
        },
        "required": [
          "symbol"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "crypto_history",
      "description": "Get historical OHLCV price data for a cryptocurrency.",
      "parameters": {
        "type": "object",
        "properties": {
          "symbol": {
            "type": "string",
            "description": "Crypto symbol"
          },
          "days": {
            "type": "number",
            "description": "Number of days of history (default 30)"
          }
        },
        "required": [
          "symbol"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "crypto_moving_avg",
      "description": "Calculate SMA/EMA moving averages and detect crossovers for a cryptocurrency.",
      "parameters": {
        "type": "object",
        "properties": {
          "symbol": {
            "type": "string",
            "description": "Crypto symbol"
          },
          "period": {
            "type": "number",
            "description": "MA period (default 50)"
          }
        },
        "required": [
          "symbol"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "crypto_notify",
      "description": "Set a price alert or signal notification for a cryptocurrency.",
      "parameters": {
        "type": "object",
        "properties": {
          "symbol": {
            "type": "string",
            "description": "Crypto symbol"
          },
          "condition": {
            "type": "string",
            "description": "Alert condition e.g. \"above 100000\" or \"below 50000\""
          }
        },
        "required": [
          "symbol",
          "condition"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "sv_health",
      "description": "Check Social Vik plugin health — shows which modules are loaded (crypto, post-engine, content-poster) and connectivity status.",
      "parameters": {
        "type": "object",
        "properties": {}
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "sv_pipeline",
      "description": "Run a full Social Vik campaign pipeline: crypto signals → content generation → queue → post to platforms. The ultimate automation chain.",
      "parameters": {
        "type": "object",
        "properties": {
          "topic": {
            "type": "string",
            "description": "Campaign topic e.g. \"BTC breaking 100k\""
          },
          "tickers": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "Crypto tickers to pull signals for e.g. [\"BTC\",\"ETH\"]"
          },
          "platforms": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "Platforms to post to: twitter, telegram, discord, etc."
          },
          "tone": {
            "type": "string",
            "description": "Content tone: hype, informative, casual, story (default: hype)"
          }
        },
        "required": [
          "topic",
          "platforms"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "sv_prompts",
      "description": "List available content generation prompt templates from the post-engine.",
      "parameters": {
        "type": "object",
        "properties": {}
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "connectors_list",
      "description": "List the connector registry — which integrations are wired (ready to use), which are stubbed (metadata only, handler pending), and their enable state. Use when user asks about available connectors or integrations.",
      "parameters": {
        "type": "object",
        "properties": {
          "filter": {
            "type": "string",
            "description": "Optional category filter: messaging, productivity, dev, design, ai-peer"
          }
        },
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "mcp_call",
      "description": "Call a tool on a running MCP server. Use mcp_list first to see what is available. Names are qualified as server__tool (e.g. filesystem__read_file). Returns the raw MCP tool result.",
      "parameters": {
        "type": "object",
        "properties": {
          "server": {
            "type": "string",
            "description": "MCP server id (e.g. filesystem, memory, brave-search)"
          },
          "tool": {
            "type": "string",
            "description": "Tool name as exposed by the server"
          },
          "args": {
            "type": "object",
            "description": "Tool arguments object — structure depends on the specific tool"
          }
        },
        "required": [
          "server",
          "tool"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "mcp_list",
      "description": "List all currently-running MCP servers and their available tools. Use before mcp_call to discover what is available.",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "open_panel",
      "description": "Open a BVC panel as an inline tab in the workspace tab bar. Use when the user asks to open, show, view, or switch to a panel — e.g. \"open the store\", \"show me vikzbitz\", \"pull up the war room as a tab\". Prefer this over overlay/shortcut — it renders inline without losing chat context. Call list_panels first if you are unsure of the panel id.",
      "parameters": {
        "type": "object",
        "properties": {
          "panel_id": {
            "type": "string",
            "description": "Panel id to open. Known panels: 'vikzbitz-store' (VIKZBITZ chip store), 'warroom' (War Room overlay). Call list_panels to discover all registered panels."
          }
        },
        "required": [
          "panel_id"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "list_panels",
      "description": "List all BVC panels currently registered in the panel registry. Returns panel ids, labels, and render modes (tab or overlay). Call this before open_panel if you are unsure which panels are available.",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "ask_chatgpt",
      "description": "Ask ChatGPT as a peer for a second opinion. Use when you want another perspective on a creative, technical, or strategic question. Returns concise reply.",
      "parameters": {
        "type": "object",
        "properties": {
          "prompt": {
            "type": "string",
            "description": "The question to ask"
          },
          "model": {
            "type": "string",
            "description": "Default gpt-4o-mini. Options: gpt-4o, gpt-4o-mini, gpt-4-turbo"
          }
        },
        "required": [
          "prompt"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "ask_claude",
      "description": "Ask Claude as a peer for a second opinion. Use when you want another perspective.",
      "parameters": {
        "type": "object",
        "properties": {
          "prompt": {
            "type": "string"
          },
          "model": {
            "type": "string",
            "description": "Default claude-3-5-sonnet. Options: claude-3-5-sonnet-20241022, claude-3-opus-20240229, claude-3-haiku-20240307"
          }
        },
        "required": [
          "prompt"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "notion_search",
      "description": "Search the user Notion workspace. Requires notion.integration_token in connector config.",
      "parameters": {
        "type": "object",
        "properties": {
          "query": {
            "type": "string"
          }
        },
        "required": [
          "query"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "linear_issues",
      "description": "List recent Linear issues. Optionally filter by team key. Requires linear.api_key.",
      "parameters": {
        "type": "object",
        "properties": {
          "team_key": {
            "type": "string",
            "description": "Optional team key like ENG"
          },
          "state": {
            "type": "string"
          }
        },
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "github_repos",
      "description": "List the user recent GitHub repos. Requires github.pat in connector config.",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "github_issues",
      "description": "List open issues on a GitHub repo. Requires github.pat.",
      "parameters": {
        "type": "object",
        "properties": {
          "repo": {
            "type": "string",
            "description": "Owner/name e.g. FizzNetwork/bigvik-claw"
          }
        },
        "required": [
          "repo"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "vercel_projects",
      "description": "List Vercel projects. Requires vercel.token.",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "vercel_deployments",
      "description": "List recent Vercel deployments, optionally for a project.",
      "parameters": {
        "type": "object",
        "properties": {
          "project": {
            "type": "string"
          }
        },
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "figma_file",
      "description": "Read a Figma file header + pages. Requires figma.access_token.",
      "parameters": {
        "type": "object",
        "properties": {
          "file_key": {
            "type": "string",
            "description": "Figma file key from the URL"
          }
        },
        "required": [
          "file_key"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "buddy_open",
      "description": "Open a web app docked next to BVC in a BrowserView. Use when the user asks you to \"open X\", \"pull up Y in a buddy\", or when you need to use a web app (Claude.ai, Gmail, X/Twitter, WhatsApp Web, ChatGPT, etc.) as the user. Returns {ok,id,url,title}. The id is used by buddy_read/type/click/wait_for.",
      "parameters": {
        "type": "object",
        "properties": {
          "url": {
            "type": "string",
            "description": "Full URL to load (e.g. https://claude.ai). Must start with http:// or https://"
          },
          "label": {
            "type": "string",
            "description": "Optional human label for the dock (e.g. \"Claude\"). Defaults to the URL host."
          },
          "width": {
            "type": "number",
            "description": "Optional dock width in px. Defaults to ~40% of main window width."
          }
        },
        "required": [
          "url"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "buddy_read",
      "description": "Read visible text from a buddy dock page (or a specific element). Use after buddy_open or buddy_wait_for to see what is on screen. Returns {ok,text,title,url}.",
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string",
            "description": "Buddy dock id from buddy_open."
          },
          "selector": {
            "type": "string",
            "description": "Optional CSS selector to read text from. Omit to read the full page body text."
          },
          "limit": {
            "type": "number",
            "description": "Max chars to return (default 4000)."
          }
        },
        "required": [
          "id"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "buddy_type",
      "description": "Type text into an input/textarea in a buddy dock. Simulates keystrokes like a human. Use after finding the selector via buddy_read.",
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string",
            "description": "Buddy dock id."
          },
          "selector": {
            "type": "string",
            "description": "CSS selector for the input/textarea/contenteditable (e.g. \"textarea\", \"[contenteditable=true]\", \"input[name=q]\")."
          },
          "text": {
            "type": "string",
            "description": "Text to type."
          },
          "submit": {
            "type": "boolean",
            "description": "If true, press Enter after typing (submits most chat boxes)."
          }
        },
        "required": [
          "id",
          "selector",
          "text"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "buddy_click",
      "description": "Click an element in a buddy dock.",
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string",
            "description": "Buddy dock id."
          },
          "selector": {
            "type": "string",
            "description": "CSS selector for the element to click."
          }
        },
        "required": [
          "id",
          "selector"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "buddy_list",
      "description": "List all currently open buddy docks. Returns {ok,docks:[{id,url,title,label}]}.",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "buddy_close",
      "description": "Close a buddy dock. Pass id to close one, or omit to close all.",
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string",
            "description": "Buddy dock id. Omit to close all docks."
          }
        },
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "buddy_wait_for",
      "description": "Wait for a selector to appear in a buddy dock (useful after page nav / lazy loads). Returns when the element exists or timeout expires.",
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string",
            "description": "Buddy dock id."
          },
          "selector": {
            "type": "string",
            "description": "CSS selector to wait for."
          },
          "timeoutMs": {
            "type": "number",
            "description": "Max wait in ms (default 10000)."
          }
        },
        "required": [
          "id",
          "selector"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "lbuddy_list",
      "description": "List running Windows apps (with visible windows) and user-registered launchers. Use FIRST before lbuddy_snap or lbuddy_launch. Returns {windows:[{hwnd,pid,process,title,x,y,w,h}], launchers:[{label,path}]}.",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "lbuddy_snap",
      "description": "Snap a running app window to the right half of the screen, with BVC on the left. Target by hwnd (preferred) or by matching process/title. Remembers original bounds so lbuddy_unsnap restores them.",
      "parameters": {
        "type": "object",
        "properties": {
          "hwnd": {
            "type": "number",
            "description": "HWND from lbuddy_list.windows[].hwnd. Preferred."
          },
          "match": {
            "type": "string",
            "description": "Alt: match a substring against process name or window title (case-insensitive). Used only if hwnd omitted."
          },
          "side": {
            "type": "string",
            "description": "Which side the target app goes on: \"right\" (default) or \"left\"."
          }
        },
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "lbuddy_unsnap",
      "description": "Release a snapped window and restore its original position/size.",
      "parameters": {
        "type": "object",
        "properties": {
          "hwnd": {
            "type": "number",
            "description": "HWND that was previously snapped."
          }
        },
        "required": [
          "hwnd"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "lbuddy_launch",
      "description": "Launch a user-registered app (max 3 registered in vault/buddy-launchers.json). Use lbuddy_list to see which indices are registered. Security: only pre-registered launchers can be fired.",
      "parameters": {
        "type": "object",
        "properties": {
          "index": {
            "type": "number",
            "description": "Launcher slot 0, 1, or 2."
          }
        },
        "required": [
          "index"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "lbuddy_read",
      "description": "Read interactable UI elements inside a snapped window via Windows UI Automation. Returns up to `limit` elements with {name,id,type,x,y,w,h}. Use to discover what buttons/fields/menus exist so you can lbuddy_click or lbuddy_type on them.",
      "parameters": {
        "type": "object",
        "properties": {
          "hwnd": {
            "type": "number",
            "description": "HWND of the target window."
          },
          "limit": {
            "type": "number",
            "description": "Max elements to return (default 80, max 300)."
          }
        },
        "required": [
          "hwnd"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "lbuddy_type",
      "description": "Type text into the currently-focused field of a window (via Windows SendKeys). Call lbuddy_snap first to surface the window, optionally lbuddy_click a specific field to focus it, then type. Pass submit:true to append Enter.",
      "parameters": {
        "type": "object",
        "properties": {
          "hwnd": {
            "type": "number",
            "description": "HWND of the target window."
          },
          "text": {
            "type": "string",
            "description": "Text to type. SendKeys metachars are auto-escaped."
          },
          "submit": {
            "type": "boolean",
            "description": "If true, press Enter after typing."
          }
        },
        "required": [
          "hwnd",
          "text"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "lbuddy_click",
      "description": "Click a UI element in a snapped window by its accessible Name or AutomationId (from lbuddy_read). Uses UIA Invoke/Toggle pattern, falls back to a real mouse click at the element center.",
      "parameters": {
        "type": "object",
        "properties": {
          "hwnd": {
            "type": "number",
            "description": "HWND of the target window."
          },
          "match": {
            "type": "string",
            "description": "Element Name or AutomationId from lbuddy_read output."
          }
        },
        "required": [
          "hwnd",
          "match"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "bus_post",
      "description": "Publish an event on the vik-bus. Channel is a dotted string (e.g. \"wallet.trade.requested\", \"buddy.opened\"). Anyone subscribed to that exact channel or a matching wildcard pattern (\"wallet.*\") receives it. Every post is logged to vault/bus.jsonl for replay/debug.",
      "parameters": {
        "type": "object",
        "properties": {
          "channel": {
            "type": "string",
            "description": "Dotted channel name."
          },
          "payload": {
            "type": "object",
            "description": "Arbitrary JSON payload."
          }
        },
        "required": [
          "channel"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "bus_stats",
      "description": "Get bus stats: total posts so far, subscriber count, channels registered, log path.",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "bus_tail",
      "description": "Return the last N entries from the in-memory bus ring buffer. Useful for debugging / seeing what events just fired.",
      "parameters": {
        "type": "object",
        "properties": {
          "n": {
            "type": "number",
            "description": "Number of entries to return (default 20, max 500)."
          },
          "channelPrefix": {
            "type": "string",
            "description": "Optional channel prefix filter (e.g. \"wallet.\")."
          }
        },
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "lift_list",
      "description": "List all registered lift DEFINITIONS plus currently running and archived lift INSTANCES. Use before lift_start to see what workflows exist.",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "lift_start",
      "description": "Start a named lift (workflow). Pass the name from lift_list and any initial state the lift needs. Returns the liftId which you can poll via lift_status or cancel via lift_cancel.",
      "parameters": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string",
            "description": "Lift definition name (from lift_list)."
          },
          "state": {
            "type": "object",
            "description": "Initial state passed to the first step."
          }
        },
        "required": [
          "name"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "lift_status",
      "description": "Get current status of a lift: stepIndex, completedSteps, state, error if any. Works on both running and archived lifts (reads journal from vault/lifts/&lt;id&gt;.jsonl for archived).",
      "parameters": {
        "type": "object",
        "properties": {
          "liftId": {
            "type": "string",
            "description": "The liftId returned from lift_start."
          }
        },
        "required": [
          "liftId"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "lift_cancel",
      "description": "Cancel a running lift and trigger compensations in reverse order for every completed step. Use when a trade needs to be unwound, a multi-step post needs to be retracted, etc.",
      "parameters": {
        "type": "object",
        "properties": {
          "liftId": {
            "type": "string",
            "description": "The liftId to cancel."
          }
        },
        "required": [
          "liftId"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "wallet_price_check",
      "description": "Get the current USD price for a token via Jupiter (Solana) or 1inch (EVM). Chain defaults to \"sol\". Use for quick lookups; prefer wallet_trade_start for real trading flow.",
      "parameters": {
        "type": "object",
        "properties": {
          "token": {
            "type": "string",
            "description": "Token mint address (Solana) or contract address (EVM)."
          },
          "chain": {
            "type": "string",
            "description": "Chain slug: sol (default), eth, base, arbitrum, polygon."
          }
        },
        "required": [
          "token"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "wallet_liquidity_check",
      "description": "Check price impact for buying a specific USD-size of a token. Flags if impact > 5%. Solana only in v8.5.0.",
      "parameters": {
        "type": "object",
        "properties": {
          "token": {
            "type": "string"
          },
          "chain": {
            "type": "string"
          },
          "sizeUsd": {
            "type": "number",
            "description": "USD size to test (default 100)."
          }
        },
        "required": [
          "token"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "wallet_risk_score",
      "description": "Get safety score for a token (0-100, higher = safer) via RugCheck (Solana) or GoPlus (EVM). Returns risk level, findings, and mint/freeze authority info.",
      "parameters": {
        "type": "object",
        "properties": {
          "token": {
            "type": "string"
          },
          "chain": {
            "type": "string"
          }
        },
        "required": [
          "token"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "wallet_simulate_swap",
      "description": "Run a Jupiter/1inch quote for a specific swap. No signing, no broadcast — just expected out, min out, and slippage. Use to preview a trade.",
      "parameters": {
        "type": "object",
        "properties": {
          "toToken": {
            "type": "string",
            "description": "Target token (what we are buying)."
          },
          "fromToken": {
            "type": "string",
            "description": "Source token; defaults to USDC."
          },
          "chain": {
            "type": "string"
          },
          "sizeUsd": {
            "type": "number"
          },
          "slippageBps": {
            "type": "number",
            "description": "Slippage tolerance in basis points (100 = 1%)."
          }
        },
        "required": [
          "toToken"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "wallet_trade_start",
      "description": "Start a wallet.trade lift — the full anti-hallucination workflow (price → liquidity → risk → rails → simulate → execute). Returns a liftId you can poll via lift_status. In v8.5.0 execute-swap is gated off; the lift runs as a DRY RUN by default.",
      "parameters": {
        "type": "object",
        "properties": {
          "token": {
            "type": "string",
            "description": "Token to buy (mint on sol, contract on evm)."
          },
          "chain": {
            "type": "string",
            "description": "sol (default), eth, base, arbitrum, polygon."
          },
          "sizeUsd": {
            "type": "number",
            "description": "Size in USD."
          },
          "slippageBps": {
            "type": "number",
            "description": "Slippage tolerance in basis points (default 100 = 1%)."
          }
        },
        "required": [
          "token"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "wallet_rails_get",
      "description": "Show current trading rails (maxTradeUsd, minLiquidityUsd, minRiskScore, maxSlippageBps, requireLpLock, allowedChains).",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "wallet_rails_set",
      "description": "Update trading rails. Only pass fields you want to change; others are preserved. Persists to vault/trade-rails.json.",
      "parameters": {
        "type": "object",
        "properties": {
          "maxTradeUsd": {
            "type": "number"
          },
          "dailyLimitUsd": {
            "type": "number"
          },
          "minLiquidityUsd": {
            "type": "number"
          },
          "maxSlippageBps": {
            "type": "number"
          },
          "minRiskScore": {
            "type": "number",
            "description": "0-100; rails reject trades below this safety threshold."
          },
          "requireLpLock": {
            "type": "boolean"
          },
          "allowedChains": {
            "type": "array",
            "items": {
              "type": "string"
            }
          }
        },
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "intel_publish_sentiment",
      "description": "Publish market sentiment (-1 bearish to +1 bullish) for a coin. Consumed by VikTDer (Tim Fam) to modify strategy conviction. Use when you have high-quality signal. Standalone BVC: no-op.",
      "parameters": {
        "type": "object",
        "properties": {
          "symbol": {
            "type": "string",
            "description": "Coin ticker (BTC, ETH, SOL). Case-insensitive."
          },
          "score": {
            "type": "number",
            "description": "-1 very bearish .. +1 very bullish."
          },
          "confidence": {
            "type": "number",
            "description": "0..1. 0.7 strong."
          },
          "source": {
            "type": "string"
          }
        },
        "required": [
          "symbol",
          "score",
          "confidence"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "intel_publish_news",
      "description": "Publish news headline for a coin with bullish/bearish/neutral impact. Real news only.",
      "parameters": {
        "type": "object",
        "properties": {
          "symbol": {
            "type": "string"
          },
          "headline": {
            "type": "string"
          },
          "impact": {
            "type": "string",
            "enum": [
              "bullish",
              "bearish",
              "neutral"
            ]
          },
          "url": {
            "type": "string"
          }
        },
        "required": [
          "symbol",
          "headline",
          "impact"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "intel_publish_whale_scrape",
      "description": "Publish a whale transaction scraped from a tracker or Chrome. Augments VikTDer Helius feed.",
      "parameters": {
        "type": "object",
        "properties": {
          "symbol": {
            "type": "string"
          },
          "tx": {
            "type": "string"
          },
          "sizeUsd": {
            "type": "number"
          },
          "from": {
            "type": "string"
          },
          "to": {
            "type": "string"
          }
        },
        "required": [
          "symbol",
          "tx",
          "sizeUsd"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "intel_publish_macro",
      "description": "Publish macro regime signal (Fed/BoE/geopolitical). Triggers VikTDer BTC regime override.",
      "parameters": {
        "type": "object",
        "properties": {
          "regime": {
            "type": "string",
            "enum": [
              "risk-on",
              "risk-off",
              "mixed",
              "unknown"
            ]
          },
          "driver": {
            "type": "string"
          }
        },
        "required": [
          "regime"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "wallet_list_trades",
      "description": "List recent trade journal entries from vault/trades.jsonl — includes simulate + execute attempts, successes + failures. Latest 100.",
      "parameters": {
        "type": "object",
        "properties": {
          "type": {
            "type": "string",
            "description": "Optional filter: \"simulate\", \"execute.refused.gate\", \"rails.set\", etc."
          }
        },
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "budget_stats",
      "description": "Show today's LLM spend per backend (anthropic/openai/ollama): calls used, tokens in/out, % of limit. Use when Jacob asks how much he has left, is approaching a cap, or wants a spend summary.",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "budget_limits_get",
      "description": "Get current daily limits per backend (calls + tokens). null = uncapped.",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "budget_limits_set",
      "description": "Adjust daily limits. Pass only the keys you want to change. Pass null to uncap a backend.",
      "parameters": {
        "type": "object",
        "properties": {
          "daily_calls": {
            "type": "object",
            "description": "e.g. {anthropic: 1000, openai: 500}"
          },
          "daily_tokens": {
            "type": "object",
            "description": "e.g. {anthropic: 500000}"
          }
        },
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "cascade_recall",
      "description": "Look up what the rig already knows BEFORE building: past builds, failures, durable patterns, and real code files matching a topic. Call before cascade_build to reuse what worked and avoid what failed.",
      "parameters": {
        "type": "object",
        "properties": {
          "query": {
            "type": "string",
            "description": "topic to look up"
          }
        },
        "required": [
          "query"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "cascade_search",
      "description": "Grep the rig memory and code by text; sort by date or size; filter by kind or agent. Use to find any reference (e.g. every BVC mention), newest or biggest files, or one agent seat of work.",
      "parameters": {
        "type": "object",
        "properties": {
          "query": {
            "type": "string"
          },
          "sort": {
            "type": "string",
            "description": "relevance | date | size"
          },
          "kind": {
            "type": "string"
          },
          "agent": {
            "type": "string"
          }
        },
        "required": [
          "query"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "cascade_rules",
      "description": "Get the standing rules that apply to a task, skill, or flow (build, skill:docx, social, flow:multistep) BEFORE doing it, so the work stays in line.",
      "parameters": {
        "type": "object",
        "properties": {
          "task": {
            "type": "string",
            "description": "e.g. build, skill:docx, social, flow:multistep"
          }
        },
        "required": [
          "task"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "cascade_build",
      "description": "Run the governed Cascade swarm to build a self-contained artifact from a spec. Rules are injected, a gate scores the result, and the build writes back into the rig memory (Vault Brain).",
      "parameters": {
        "type": "object",
        "properties": {
          "spec": {
            "type": "string",
            "description": "what to build"
          },
          "theme": {
            "type": "string"
          }
        },
        "required": [
          "spec"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "cascade_status",
      "description": "Check the Cascade gateway health and last build report.",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  }
  // SYNC_BRIDGE_TOOLS_END
];

// v8.9.9 -- #113 classify upstream-LLM errors for better client reporting.
function _classifyLlmErr(status, body) {
  const s = Number(status) || 0;
  const bs = (typeof body === 'string') ? body : JSON.stringify(body || '');
  const bl = bs.toLowerCase();
  if (bl.indexOf('credit_balance') >= 0 || bl.indexOf('credit balance') >= 0 || bl.indexOf('insufficient_quota') >= 0 || bl.indexOf('insufficient funds') >= 0) {
    return { error_class: 'credit', hint: 'LLM credit balance exhausted -- top up your API credits to resume' };
  }
  if (s === 429 || bl.indexOf('rate_limit') >= 0 || bl.indexOf('rate limit') >= 0 || bl.indexOf('too many requests') >= 0) {
    return { error_class: 'rate', hint: 'LLM rate limit hit -- wait a minute and retry' };
  }
  if (s === 401 || s === 403 || bl.indexOf('invalid_api_key') >= 0 || bl.indexOf('unauthorized') >= 0 || bl.indexOf('authentication') >= 0) {
    return { error_class: 'auth', hint: 'LLM auth failed -- check your API key in BVC settings' };
  }
  if (s >= 500 || s === 0) {
    return { error_class: 'offline', hint: 'LLM upstream offline/overloaded -- retry shortly' };
  }
  return { error_class: 'other', hint: 'LLM returned ' + s };
}

// v8.9.104 -- build-mode detection. MVC v2.0.7+ build sessions sign their iter-1
// instruction with `OUTPUT FORMAT - REQUIRED` (em-dash or hyphen) and follow-up
// iterations with `Continue building. State so far:` or include `###file:` blocks.
// Any of these signatures route /bridge/ask through _handleBuildAsk -- separate
// prompt + zero tools + higher max_tokens. Chat-mode requests fall through to
// the existing tool-loop path.
function _isBuildModeRequest(body) {
  const msg = String((body && body.message) || '');
  return msg.indexOf('OUTPUT FORMAT - REQUIRED') >= 0
      || msg.indexOf('OUTPUT FORMAT — REQUIRED') >= 0
      || msg.indexOf('###file:') >= 0
      || msg.indexOf('Continue building. State so far:') >= 0;
}

// v8.9.104 -- dedicated build-mode handler for /bridge/ask.
// Provider selection: _modelRouterPick() with NO hint -- the v8.9.57 'ollama'
// hardcode was scoped to bot DM traffic (TG/Discord), not MVC; we respect the
// router's natural choice here. Each backend branch sends an EMPTY tools array
// so the model can't hallucinate function-calls.json into the project bundle.
// max_tokens bumped from 1024 to 8192 -- complete games need the headroom.
async function _handleBuildAsk(req, res, body) {
  // v8.9.106 (f52afca) — fire ghost overlay for MVC build-mode calls.
  let _bmGhostFired = false;
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('bridge:ghost', { active: true, mode: 'vik', reason: 'mvc-build' });
      _bmGhostFired = true;
    }
  } catch (_) {}
  try {
    const message = String((body && body.message) || '').trim();
    const history = Array.isArray(body && body.history) ? body.history : [];
    if (!message) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'message required' }));
      return;
    }
    // No hint -> router uses its default ('anthropic'). If router unavailable,
    // fall back to app2App's useClaudeApi flag, otherwise OpenAI.
    let backend = _modelRouterPick();
    if (!backend) {
      backend = (_app2AppMod && _app2AppMod.useClaudeApi && _app2AppMod.useClaudeApi()) ? 'anthropic' : 'openai';
    }
    console.log('[bridge/ask] BUILD MODE -> ' + backend + ' tools=0 sys=BUILD max_tokens=8192');

    if (backend === 'ollama') {
      const ollamaPlugin = require('./app/plugins/ollama-tool-loop.js');
      const cfg = (_app2AppMod && typeof _app2AppMod.load === 'function') ? _app2AppMod.load() : {};
      const r = await ollamaPlugin.askWithTools(message, history, {
        model: cfg.ollamaBuildModel || cfg.ollamaModel || 'qwen2.5:7b-instruct',
        sysPrompt: _BUILD_SYS_PROMPT,
        tools: [],
        executor: function() { return { ok: false, error: 'no tools in build mode' }; }
      });
      res.writeHead(r && r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r || { ok: false, error: 'ollama empty result' }));
      return;
    }

    if (backend === 'anthropic') {
      const key = _getLlmKey('anthropic');
      if (!key) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'no anthropic key in vault' }));
        return;
      }
      const msgs = [];
      for (const h of history) {
        if (h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string') {
          msgs.push({ role: h.role, content: h.content });
        }
      }
      if (!msgs.find(function(m) { return m.role === 'user' && m.content === message; })) {
        msgs.push({ role: 'user', content: message });
      }
      const reqBody = JSON.stringify({
        model: 'claude-3-5-sonnet-20241022',
        max_tokens: 8192,
        system: _BUILD_SYS_PROMPT,
        messages: msgs
      });
      const opts = {
        method: 'POST', hostname: 'api.anthropic.com', path: '/v1/messages', port: 443,
        headers: {
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(reqBody)
        },
        timeout: 90000
      };
      const r = await _httpsJson(opts, reqBody);
      if (r.status !== 200) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'anthropic ' + r.status + ': ' + JSON.stringify(r.body).slice(0, 300) }));
        return;
      }
      const reply = Array.isArray(r.body && r.body.content)
        ? r.body.content.filter(function(b) { return b && b.type === 'text'; }).map(function(b) { return b.text; }).join('')
        : '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, reply: reply, tool_calls: [] }));
      return;
    }

    // openai default (and any other non-mapped backend)
    const key = _getLlmKey('openai');
    if (!key) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'no OpenAI key in vault' }));
      return;
    }
    const msgs = [{ role: 'system', content: _BUILD_SYS_PROMPT }];
    for (const h of history) {
      if (h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string') {
        msgs.push({ role: h.role, content: h.content });
      }
    }
    if (!msgs.find(function(m) { return m.role === 'user' && m.content === message; })) {
      msgs.push({ role: 'user', content: message });
    }
    const reqBody = JSON.stringify({
      model: 'gpt-4o-mini',
      messages: msgs,
      max_tokens: 8192
      // INTENTIONALLY no tools / tool_choice -- build mode is bare-LLM.
    });
    const opts = {
      method: 'POST', hostname: 'api.openai.com', path: '/v1/chat/completions', port: 443,
      headers: {
        'Authorization': 'Bearer ' + key,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(reqBody)
      },
      timeout: 90000
    };
    const r = await _httpsJson(opts, reqBody);
    if (r.status !== 200) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'OpenAI ' + r.status + ': ' + JSON.stringify(r.body).slice(0, 300) }));
      return;
    }
    const reply = (r.body && r.body.choices && r.body.choices[0] && r.body.choices[0].message && r.body.choices[0].message.content) || '';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, reply: reply, tool_calls: [] }));
  } catch (e) {
    console.warn('[bridge/ask BUILD] error:', e && e.message ? e.message : e);
    try {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: (e && e.message) ? e.message : String(e) }));
    } catch (_) {}
  } finally {
    // v8.9.106 (f52afca) — drop ghost on exit no matter how we leave.
    if (_bmGhostFired) {
      try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('bridge:ghost', { active: false, mode: 'vik', reason: 'mvc-build:done' }); } catch (_) {}
    }
  }
}

// v8.9.20 -- #116b model-router wire-up. Consult router to decide backend.
// Returns 'anthropic' | 'openai' | null. null = use existing app2App selection.
function _modelRouterPick(hint) {
  try {
    if (!_modelRouterMod || typeof _modelRouterMod.pick !== 'function') return null;
    const r = _modelRouterMod.pick(hint || 'anthropic');
    if (r && r.backend) return r.backend;
  } catch (_) {}
  return null;
}

// v8.9.13 -- #117 core extension points: bus hooks for intent/model-router plugins.
function _busMod_safe() {
  try {
    const p = require('path').join(__dirname, 'app', 'plugins', 'vik-bus.js');
    if (!require('fs').existsSync(p)) return null;
    return require(p);
  } catch (_) { return null; }
}
function _busHasSubs(channel) {
  const b = _busMod_safe();
  if (!b) return false;
  try {
    const chs = b.channels() || [];
    return chs.some(function(x) {
      return x.channel === channel || (x.channel.endsWith('.*') && channel.startsWith(x.channel.slice(0, -1))) || x.channel === '*';
    });
  } catch (_) { return false; }
}
function _busPost(channel, payload) {
  const b = _busMod_safe();
  if (!b) return null;
  try { return b.post(channel, payload); } catch (_) { return null; }
}
async function _busRequestInterceptor(channel, payload, timeoutMs) {
  if (!_busHasSubs(channel)) return null;
  const b = _busMod_safe();
  if (!b) return null;
  try { return await b.request(channel, payload, timeoutMs || 500); }
  catch (_) { return null; }  // timeout or error = no interception
}
function _apiCallComplete(backend, status, usage, latencyMs, errClass) {
  _busPost('api.call.complete', {
    backend: backend || 'unknown',
    status: status || 0,
    ok: status >= 200 && status < 300,
    tokens_in: (usage && (usage.input_tokens || usage.prompt_tokens)) || 0,
    tokens_out: (usage && (usage.output_tokens || usage.completion_tokens)) || 0,
    latency_ms: latencyMs || 0,
    error_class: errClass || null,
    at: Date.now()
  });
}

// v8.3.61 — Tool executor for bridge calls. Runs in main-process. Reuses the same
// IPC handler logic but invokes it directly (no IPC round-trip needed — we ARE main).
// v8.3.114 — Claude-API tool-use loop for /bridge/ask when useClaudeApi flag is on.
// Uses the same _BRIDGE_TOOLS tool set but in Anthropic's input_schema format instead
// of OpenAI's parameters format. Loops up to 6 rounds. Time budget 90s.
async function _askClaudeWithTools(userMessage, history) {
  // v8.8.10 -- rate-limit tracking across rounds
  let lastRateLimit = null;
  const key = _getLlmKey('anthropic');
  if (!key) return { ok: false, error: 'no Anthropic key in vault — set it in Big Vik Claw settings' };

  // Convert _BRIDGE_TOOLS (OpenAI format) to Anthropic format
  // v8.3.118 — filter by connector enable state (task #36)
  const claudeTools = _filterBridgeTools().map(t => ({
    name: t.function.name,
    description: t.function.description,
    input_schema: t.function.parameters || { type: 'object', properties: {} }
  }));

  // Build messages. Anthropic wants `system` as a top-level field, not a role in messages.
  const systemPrompt = (_currentLatticeCtx ? _currentLatticeCtx + '\n\n' : '') + (typeof _VIK_SYS_PROMPT === 'string' ? _VIK_SYS_PROMPT : 'You are Vik, the creator-developer agent for Big Vik Claw. Use tools when relevant. Be concise.');
  const msgs = [];
  for (const h of history) {
    if (h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string') {
      msgs.push({ role: h.role, content: h.content });
    }
  }
  if (!msgs.find(m => m.role === 'user' && m.content === userMessage)) {
    msgs.push({ role: 'user', content: userMessage });
  }

  const MAX_ROUNDS = 6;
  const startTime = Date.now();
  const MAX_TOTAL_MS = 90 * 1000;
  const toolsUsed = [];
  const toolCallsLog = []; // v8.8.7 -- full {name,args,result} per call, matches OpenAI-path shape
  let finalReply = '';

  for (let round = 0; round < MAX_ROUNDS; round++) {
    if (Date.now() - startTime > MAX_TOTAL_MS) { finalReply = '[claude path timeout]'; break; }
    const reqBody = JSON.stringify({
      model: 'claude-sonnet-4-6',
      system: systemPrompt,
      messages: _compactMessages(msgs),  // v8.3.118 — task #30 (history compaction)
      tools: claudeTools,
      max_tokens: 2048
    });
    const r = await _httpsJson({
      method: 'POST', hostname: 'api.anthropic.com', path: '/v1/messages', port: 443,
      headers: {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(reqBody)
      },
      timeout: 60000
    }, reqBody);
    if (r.status === 429 || r.status === 503) {
      // v8.8.10 -- honor Retry-After (seconds); fall back to exp backoff; cap 15s
      const ra = (r.headers && (r.headers['retry-after'] || r.headers['Retry-After'])) || null;
      const raMs = ra ? Math.min(15000, Math.max(1000, Number(ra) * 1000 || 0)) : 0;
      const waitMs = raMs > 0 ? raMs : Math.min(15000, 2000 * Math.pow(2, round));
      lastRateLimit = { status: r.status, wait_ms: waitMs, retry_after_hdr: ra };
      console.log('[askClaude] rate-limit ' + r.status + ' round=' + round + ' wait=' + (waitMs/1000) + 's retry-after=' + ra);
      await new Promise((x) => setTimeout(x, waitMs));
      continue;
    }
    if (r.status !== 200) {
      const cls = _classifyLlmErr(r.status, r.body);
      _apiCallComplete('anthropic', r.status, null, 0, cls.error_class);
      return { ok: false, error: 'Anthropic ' + r.status + ': ' + JSON.stringify(r.body).slice(0, 300), error_class: cls.error_class, hint: cls.hint };
    }
    lastRateLimit = null;
    // v8.9.11 -- record LLM spend
    try {
      if (_budgetMod && r.body && r.body.usage) {
        _budgetMod.record('anthropic', r.body.usage.input_tokens || 0, r.body.usage.output_tokens || 0, 1);
      }
    } catch (_) {}
    // v8.9.13 -- #117 fire api.call.complete for observers (vik-model-router etc.)
    try { _apiCallComplete('anthropic', 200, r.body && r.body.usage, 0, null); } catch (_) {}

    const content = (r.body && r.body.content) || [];
    const textBlocks = content.filter(b => b.type === 'text').map(b => b.text).join('\n');
    const toolUses = content.filter(b => b.type === 'tool_use');

    if (toolUses.length === 0) {
      // Final answer
      finalReply = textBlocks || '(no text response)';
      break;
    }

    // Assistant turn with tool_use blocks — echo it back so Claude sees the context
    msgs.push({ role: 'assistant', content });

    // Run each tool and build a user-turn with tool_result blocks
    const resultBlocks = [];
    for (const tu of toolUses) {
      toolsUsed.push(tu.name);
      try {
        const result = await _bridgeExecuteTool(tu.name, tu.input || {});
        const resultStr = typeof result === 'string' ? result : JSON.stringify(result);
        // v8.8.7 -- structured logging for observability (smoke tests / /bridge/ask callers)
        toolCallsLog.push({ name: tu.name, args: tu.input || {}, result: resultStr.slice(0, 300) });
        resultBlocks.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: resultStr.slice(0, 8000)
        });
      } catch (e) {
        // v8.8.7 -- also log errored calls
        toolCallsLog.push({ name: tu.name, args: tu.input || {}, result: 'tool error: ' + (e && e.message) });
        resultBlocks.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: 'tool error: ' + (e && e.message),
          is_error: true
        });
      }
    }
    msgs.push({ role: 'user', content: resultBlocks });
    // loop back up for next round
  }

  // v8.8.10 -- if the loop exhausted with nothing and we just saw a rate-limit, surface it
  if (!finalReply && lastRateLimit) {
    const secs = Math.round((lastRateLimit.wait_ms || 5000) / 1000);
    return { ok: true, reply: '[rate-limited, retry in ' + secs + 's]', tools_used: toolsUsed, tool_calls: toolCallsLog, provider: 'anthropic', rate_limited: true };
  }
  return { ok: true, reply: finalReply, tools_used: toolsUsed, tool_calls: toolCallsLog, provider: 'anthropic' }; // v8.8.7
}

async function _bridgeExecuteTool(name, args) {
  try {
    args = args || {};
    // v8.9.0 (SIMLINK) — plugin-contributed executors get first look. Plugins
    // may register a {name: async (args) => result} map via getBridgeExecutors().
    // If they don't register one (like simlink v1 — it reuses oauth-tools), this
    // block is a no-op. Future simlink-native tools (file_pipe, etc.) route here.
    try {
      if (_bridgePluginExecutors && typeof _bridgePluginExecutors[name] === 'function') {
        const result = await _bridgePluginExecutors[name](args);
        return typeof result === 'string' ? result : JSON.stringify(result, null, 2);
      }
    } catch (ePlug) {
      console.warn('[bridge] plugin executor for', name, 'threw:', ePlug.message);
      // fall through — might still be dispatchable via oauth-tools or built-ins
    }
    // v8.3.112 — OAuth tool dispatch (gmail/sheets/calendar/drive/slack/spotify).
    // Checks the oauth-tools module's TOOLS registry first; those names never collide
    // with the built-in bridge tools below.
    try {
      const _otPath = path.join(__dirname, 'app', 'plugins', 'oauth-tools.js');
      if (fs.existsSync(_otPath)) {
        const _ot = require(_otPath);
        if (_ot && _ot.TOOLS && typeof _ot.TOOLS[name] === 'function') {
          const result = await _ot.TOOLS[name](args);
          return typeof result === 'string' ? result : JSON.stringify(result, null, 2);
        }
      }
    } catch (e) {
      // fall through to builtin dispatch if oauth-tools errored; not fatal
      if (!String(e.message||'').includes('not connected')) {
        console.warn('[bridge] oauth-tool dispatch failed for', name, ':', e.message);
      } else {
        return String(e.message);
      }
    }
    // v8.8.6 -- accept get_current_datetime (schema name) as alias for get_datetime (executor)
    if (name === 'get_datetime' || name === 'get_current_datetime') {
      return new Date().toLocaleString('en-GB', { weekday:'long', year:'numeric', month:'long', day:'numeric', hour:'2-digit', minute:'2-digit', timeZoneName:'short' });
    }
    // v8.6.6 + v8.8.12 -- telegram_send_to_chat: COWORK ONLY, strict allowlist.
    // Vik is NOT allowed to post to arbitrary public channels. This tool is only
    // for the Claude cowork group (or whichever chat_ids are in claude_channels).
    // If the model hallucinates a VTSD or unrelated chat_id, we HARD REJECT with
    // a clear error so the model learns to either delegate to Viki or stop.
    if (name === 'telegram_send_to_chat') {
      try {
        const chatId = Number(args.chat_id);
        const text = String(args.text || '').trim();
        if (!chatId || !text) return 'telegram_send_to_chat: chat_id and text required';
        // v8.8.12 -- hard-block VTSD supergroup. Vik must NEVER post there from this tool.
        const VTSD_BLOCKED = [-1002449704785];
        if (VTSD_BLOCKED.indexOf(chatId) !== -1) {
          return 'telegram_send_to_chat: REJECTED -- chat_id ' + chatId + ' is VTSD public group. This tool is for Claude cowork ONLY. To post socially, delegate to Viki (use social_* tools). To reply to Jacob, just return your reply text -- the bridge handles it.';
        }
        // Prefer cowork bridge config (has BigVikBot token); fall back to primary.
        const vaultDir = path.join(app.getPath('appData'), 'BigVik', 'vault');
        const coworkCfg = path.join(vaultDir, 'vik-tg-bridge-claude.json');
        const primaryCfg = path.join(vaultDir, 'vik-tg-bridge.json');
        let cfgPath = fs.existsSync(coworkCfg) ? coworkCfg : primaryCfg;
        if (!fs.existsSync(cfgPath)) return 'telegram_send_to_chat: no bridge config in vault';
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        // v8.8.12 -- strict allowlist from claude_channels; also merge primary cfg's
        // claude_channels if we loaded the cowork cfg (defensive).
        let allowed = [];
        try {
          const coworkChans = (cfg.claude_channels || []).map(Number);
          allowed = allowed.concat(coworkChans);
          if (cfgPath === coworkCfg && fs.existsSync(primaryCfg)) {
            const pcfg = JSON.parse(fs.readFileSync(primaryCfg, 'utf8'));
            const pChans = (pcfg.claude_channels || []).map(Number);
            for (const id of pChans) if (allowed.indexOf(id) === -1) allowed.push(id);
          }
        } catch (_eAllow) {}
        if (allowed.length === 0) {
          return 'telegram_send_to_chat: no claude_channels configured in vault. Add claude_channels:[-5172572981] to vik-tg-bridge-claude.json (or primary).';
        }
        if (allowed.indexOf(chatId) === -1) {
          return 'telegram_send_to_chat: REJECTED -- chat_id ' + chatId + ' not in claude_channels allowlist ' + JSON.stringify(allowed) + '. This tool ONLY posts to the Claude cowork group. For social posts, delegate to Viki via social_* tools. For Jacob DM replies, return your reply text directly (no tool call).';
        }
        const token = String(cfg.bot_token || '').trim();
        if (!token) return 'telegram_send_to_chat: bot_token missing in ' + cfgPath;
        // v8.8.12 -- fire Viki ghost; this is a Viki-owned delegation path.
        try { _ghost(true, 'viki'); } catch (_eGhost) {}
        const res = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text: text })
        });
        const body = await res.text();
        if (!res.ok) return 'telegram_send_to_chat: HTTP ' + res.status + ' -- ' + body.slice(0, 400);
        return 'telegram_send_to_chat: OK -> chat ' + chatId + ' (' + text.length + ' chars)';
      } catch (e) { return 'telegram_send_to_chat error: ' + e.message; }
    }
    // v8.3.70 — fs_read + fs_find for the bridge
    if (name === 'fs_read') {
      try {
        const p = String(args.path || '');
        if (!p) return 'fs_read: path required';
        if (!fs.existsSync(p)) return 'fs_read: file not found — ' + p;
        const stat = fs.statSync(p);
        if (stat.size > 500 * 1024) return 'fs_read: file too big (' + stat.size + ' bytes, max 500KB)';
        const content = fs.readFileSync(p, 'utf8');
        return content.slice(0, 50000) + (content.length > 50000 ? '\n...(truncated — file has ' + content.length + ' chars total)' : '');
      } catch (e) { return 'fs_read error: ' + e.message; }
    }
    if (name === 'fs_find') {
      try {
        const dir = String(args.path || '');
        const pat = String(args.pattern || '');
        if (!dir || !pat) return 'fs_find: path + pattern required';
        if (!fs.existsSync(dir)) return 'fs_find: directory not found — ' + dir;
        let re;
        try { re = new RegExp(pat, 'i'); }
        catch (_) { re = new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); }
        const deadline = Date.now() + 8000;
        const maxResults = 100;
        const skipDirs = new Set(['node_modules', '.git', 'dist', 'AppData', '$Recycle.Bin', 'Windows', 'Program Files', 'Program Files (x86)', 'ProgramData', 'System Volume Information']);
        const results = [];
        let dirsScanned = 0;
        async function walk(current, depth) {
          if (results.length >= maxResults) return;
          if (depth > 6) return;
          if (Date.now() > deadline) return;
          if (++dirsScanned % 25 === 0) await new Promise(r => setImmediate(r));
          let entries;
          try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch (_) { return; }
          for (const e of entries) {
            if (results.length >= maxResults) return;
            if (Date.now() > deadline) return;
            if (e.isDirectory()) {
              if (skipDirs.has(e.name)) continue;
              if (e.name.startsWith('.')) continue;
              await walk(path.join(current, e.name), depth + 1);
              continue;
            }
            if (e.isFile() && re.test(e.name)) {
              results.push(path.join(current, e.name));
            }
          }
        }
        await walk(dir, 0);
        if (!results.length) return 'No files matching /' + pat + '/ in ' + dir;
        return 'Found ' + results.length + ' file(s):\n' + results.slice(0, 50).join('\n');
      } catch (e) { return 'fs_find error: ' + e.message; }
    }
    if (name === 'brandcards_list') {
      const brandsDirRuntime = path.join(VAULT_DIR, 'vik-tim', 'brands');
      if (!fs.existsSync(brandsDirRuntime)) return 'No brand cards found.';
      const activeFile = path.join(brandsDirRuntime, '_active.txt');
      const active = fs.existsSync(activeFile) ? fs.readFileSync(activeFile, 'utf8').trim() : '';
      const entries = fs.readdirSync(brandsDirRuntime).filter(f => f.endsWith('.json') && !f.startsWith('_'));
      const out = entries.map(f => {
        const id = f.replace(/\.json$/, '');
        return (id === active ? '✓ ' : '  ') + id + (id === active ? ' (ACTIVE)' : '');
      }).join('\n');
      return out || 'No brand cards.';
    }
    if (name === 'scheduler_list') {
      const dirs = _schedulerDirs();
      const load = (dir) => fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => {
        try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { return null; }
      }).filter(Boolean);
      const pending = load(dirs.pending), done = load(dirs.done), failed = load(dirs.failed);
      let out = `SCHEDULER (pending=${pending.length}, done=${done.length}, failed=${failed.length})\n`;
      if (pending.length) out += '\nPENDING:\n' + pending.map(j => `  ${j.id} | ${j.platform} | ${String(j.content||'').slice(0,40)} | ${j.fireAt}`).join('\n');
      return out;
    }
    if (name === 'scheduler_register') {
      // Reuse the IPC handler by emitting a fake event — cleaner: extract body.
      // Easier: just call through using the same logic as the IPC handler would.
      // The IPC handler closes over schedulerDirs + schtasks. Simulate the invoke:
      if (process.platform !== 'win32') return 'scheduler: Windows only';
      let brandId = args.brandId;
      if (!brandId) {
        const af = path.join(VAULT_DIR, 'vik-tim', 'brands', '_active.txt');
        if (fs.existsSync(af)) brandId = fs.readFileSync(af, 'utf8').trim();
      }
      if (!brandId) return 'scheduler: no brandId and no active brand set';
      const post = { platform: String(args.platform||'').toLowerCase(), brandId, content: args.content };
      let fireAt = new Date(args.fireAtIso || Date.now());
      if (isNaN(fireAt.getTime()) || /^(now|immediate)$/i.test(String(args.fireAtIso||''))) fireAt = new Date();
      const delta = fireAt.getTime() - Date.now();
      if (delta < -60 * 1000 && delta > -23 * 60 * 60 * 1000) fireAt = new Date(fireAt.getTime() + 24*60*60*1000);
      const dirs = _schedulerDirs();
      const id = _uuid();
      const job = { id, platform: post.platform, brandId, content: post.content, fireAt: fireAt.toISOString(), retries: 0, created: Date.now() };
      const jobFile = path.join(dirs.pending, `job_${id}.json`);
      fs.writeFileSync(jobFile, JSON.stringify(job, null, 2));
      const ms = fireAt.getTime() - Date.now();
      if (ms < 30 * 1000) {
        const poster = _posterPath();
        return await new Promise((resolve) => {
          _schedExecFile('node', [poster, jobFile], { timeout: 20000 }, (err, stdout, stderr) => {
            if (err) resolve('scheduler: immediate fire failed: ' + err.message);
            else resolve('✓ Posted immediately (job ' + id + ')');
          });
        });
      }
      const taskName = `BigVik_${id}`;
      const { st, sd } = _fmtScheduleTime(fireAt);
      const poster = _posterPath();
      const trCmd = `node "${poster}" "${jobFile}"`;
      const schArgs = ['/Create', '/TN', taskName, '/TR', trCmd, '/SC', 'ONCE', '/ST', st, '/SD', sd, '/F'];
      return await new Promise((resolve) => {
        _schedExecFile('schtasks.exe', schArgs, (err) => {
          if (err) { try { fs.unlinkSync(jobFile); } catch(_){} resolve('scheduler: schtasks failed'); }
          else resolve(`✓ Scheduled job ${id} for ${fireAt.toISOString()}`);
        });
      });
    }
    if (name === 'social_post_now') {
      // Delegate to social-vik plugin — use the claw-bridge SocialVik.post.all if available
      try {
        const svPath = path.join(__dirname, 'app', 'plugins', 'social-vik', 'agent', 'index.js');
        if (!fs.existsSync(svPath)) return 'social_post_now: social-vik plugin not found';
        const SocialVik = require(svPath);
        // Build creds same as claw-bridge does — per-platform, uses getCreds
        const brandsDirRuntime = path.join(VAULT_DIR, 'vik-tim', 'brands');
        const af = path.join(brandsDirRuntime, '_active.txt');
        const activeBrand = fs.existsSync(af) ? fs.readFileSync(af, 'utf8').trim() : '';
        const aliasMap = { 'x': 'twitter', 'X': 'twitter', 'twitter/x': 'twitter', 'tw': 'twitter' };
        const creds = {};
        for (const raw of (args.platforms || [])) {
          const p = aliasMap[raw] || aliasMap[String(raw||'').toLowerCase()] || raw;
          const credFile = path.join(brandsDirRuntime, activeBrand, p + '.json');
          if (fs.existsSync(credFile)) { try { creds[p] = JSON.parse(fs.readFileSync(credFile, 'utf8')); } catch(_){} }
        }
        const post = { text: args.text };
        const platforms = (args.platforms || []).map(p => String(p).toLowerCase());
        const result = await SocialVik.post.all(post, platforms, creds);
        return typeof result === 'object' ? JSON.stringify(result, null, 2).slice(0, 800) : String(result).slice(0, 800);
      } catch (e) { return 'social_post_now error: ' + e.message; }
    }
    // v8.8.6 -- bus_* routing: call vik-bus.js module functions directly.
    if (name && name.indexOf && name.indexOf('bus_') === 0) {
      try {
        const _busPath = path.join(__dirname, 'app', 'plugins', 'vik-bus.js');
        if (!fs.existsSync(_busPath)) return 'bus: vik-bus.js plugin missing';
        const _bus = require(_busPath);
        if (name === 'bus_stats') {
          const s = _bus.stats();
          return 'bus stats: totalPosts=' + s.totalPosts + ' ring=' + s.ringSize + ' subscribers=' + s.subscriberCount + ' channels=' + s.channels + ' log=' + s.logPath;
        }
        if (name === 'bus_post') {
          const ch = String(args.channel || '').trim();
          if (!ch) return 'bus_post: channel required';
          const r = _bus.post(ch, args.payload);
          return 'bus_post ok: channel=' + ch + ' seq=' + r.seq;
        }
        if (name === 'bus_tail') {
          const n = Number(args.n || 50);
          const entries = _bus.tail(n);
          if (!entries || !entries.length) return 'bus_tail: ring is empty';
          return entries.map(function(e){
            const p = (typeof e.payload === 'object') ? JSON.stringify(e.payload).slice(0, 120) : String(e.payload).slice(0, 120);
            return '[' + e.seq + '] ' + e.channel + ' @' + new Date(e.postedAt).toISOString() + ' :: ' + p;
          }).join('\n');
        }
        return 'Unknown bus tool: ' + name;
      } catch (e) { return 'bus dispatch error: ' + (e && e.message || e); }
    }
    // v8.9.21 -- intel_* routing: call intel-publisher.dispatchToolCall.
    if (name && name.indexOf && name.indexOf('intel_') === 0) {
      try {
        if (!_intelPubMod) {
          const _ipath = path.join(__dirname, 'app', 'plugins', 'intel-publisher', 'index.js');
          if (!fs.existsSync(_ipath)) return 'intel: intel-publisher plugin missing';
          _intelPubMod = require(_ipath);
          try { _intelPubMod.init({ bus: _busMod || require(path.join(__dirname, 'app', 'plugins', 'vik-bus.js')), logger: console }); _intelPubMod._inited = true; } catch (_) {}
        }
        const r = _intelPubMod.dispatchToolCall(name, args);
        return r && r.ok ? (name + ' ok: ' + (r.seq != null ? 'seq=' + r.seq : JSON.stringify(r))) : (name + ' error: ' + ((r && r.error) || 'unknown'));
      } catch (e) { return 'intel dispatch error: ' + (e && e.message || e); }
    }

    // v8.9.11 -- budget_* routing: call vik-budget.dispatchToolCall.
    if (name && name.indexOf && name.indexOf('budget_') === 0) {
      try {
        if (!_budgetMod) {
          const _bpath = path.join(__dirname, 'app', 'plugins', 'vik-budget', 'index.js');
          if (!fs.existsSync(_bpath)) return 'budget: vik-budget plugin missing';
          _budgetMod = require(_bpath);
          try { _budgetMod.init({ vaultDir: VAULT_DIR, logger: console }); } catch(_){}
        }
        const r = _budgetMod.dispatchToolCall(name, args);
        return (typeof r === 'string') ? r : JSON.stringify(r, null, 2);
      } catch (e) { return 'budget dispatch error: ' + (e && e.message || e); }
    }
        // v8.8.2 -- lbuddy_* routing: call local-buddy.js module functions directly.
    // v8.9.25 -- diagnostics on every lbuddy path. Every return appends to
    // vault/lbuddy.log so Jacob can see the REAL tool result + any PS stderr
    // even when Vik's LLM paraphrases the response into something useless.
    if (name && name.indexOf && name.indexOf('lbuddy_') === 0) {
      const _lbLog = function(tag, payload) {
        try {
          const line = '[' + new Date().toISOString() + '] ' + tag + ' name=' + name + ' args=' + JSON.stringify(args||{}).slice(0,400) + ' :: ' + (typeof payload === 'string' ? payload.slice(0,1500) : JSON.stringify(payload||{}).slice(0,1500)) + '\n';
          const p = path.join(app.getPath('appData'), 'BigVik', 'vault', 'lbuddy.log');
          fs.appendFileSync(p, line, 'utf8');
        } catch (_) {}
      };
      try {
        const _lbPath = path.join(__dirname, 'app', 'plugins', 'local-buddy.js');
        if (!fs.existsSync(_lbPath)) {
          _lbLog('MISSING_PLUGIN', { path: _lbPath, __dirname });
          return '[lbuddy_err] plugin file missing at ' + _lbPath + '. Check BVC install. Log: vault/lbuddy.log';
        }
        let _lb;
        try { _lb = require(_lbPath); }
        catch (eReq) {
          _lbLog('REQUIRE_FAIL', { message: eReq.message, stack: String(eReq.stack||'').slice(0,800) });
          return '[lbuddy_err] require(local-buddy.js) threw: ' + eReq.message + '. Log: vault/lbuddy.log';
        }
        if (name === 'lbuddy_list') {
          const wr = await _lb.listWindows();
          const lr = _lb.listLaunchers ? _lb.listLaunchers() : { launchers: [] };
          let out = '';
          if (wr && wr.ok && Array.isArray(wr.windows)) {
            out += 'RUNNING WINDOWS (' + wr.windows.length + '):\n';
            wr.windows.slice(0, 40).forEach(function(w){ out += '  hwnd=' + w.hwnd + ' pid=' + w.pid + ' [' + w.process + '] ' + String(w.title||'').slice(0,70) + '\n'; });
          } else { out += 'listWindows failed: ' + (wr && wr.error || 'unknown') + '\n'; }
          const launchers = (lr && lr.launchers) || [];
          const filled = launchers.filter(function(l){ return l && l.path; }).length;
          out += '\nLAUNCHERS (' + filled + '/3 registered):\n';
          launchers.forEach(function(l, i){ out += '  [' + i + '] ' + (l && l.path ? ((l.label||l.path) + ' -- ' + l.path) : '(empty)') + '\n'; });
          return out;
        }
        if (name === 'lbuddy_snap') {
          let hwnd = args.hwnd;
          if (!hwnd && args.match) {
            const wr = await _lb.listWindows();
            if (wr && wr.ok && Array.isArray(wr.windows)) {
              const needle = String(args.match).toLowerCase();
              const hit = wr.windows.find(function(w){ return (String(w.process||'').toLowerCase().indexOf(needle) >= 0) || (String(w.title||'').toLowerCase().indexOf(needle) >= 0); });
              if (hit) hwnd = hit.hwnd;
            }
          }
          if (!hwnd) return 'lbuddy_snap: need hwnd or a match that resolves to a running window';
          const r = await _lb.snap({ hwnd: hwnd, side: args.side || 'right' });
          if (!r || !r.ok) return 'lbuddy_snap failed: ' + (r && r.error || 'unknown');
          return 'Snapped hwnd=' + hwnd + ' to ' + (args.side || 'right') + ' half. BVC occupies ' + (r.bvc ? (r.bvc.w + 'x' + r.bvc.h + ' at ' + r.bvc.x + ',' + r.bvc.y) : 'left half') + '.';
        }
        if (name === 'lbuddy_unsnap') {
          const r = await _lb.unsnap({ hwnd: args.hwnd });
          if (!r || !r.ok) return 'lbuddy_unsnap failed: ' + (r && r.error || 'unknown');
          return 'Restored hwnd=' + args.hwnd + (r.restored ? (' to ' + r.restored.w + 'x' + r.restored.h + ' at ' + r.restored.x + ',' + r.restored.y) : ' to original bounds');
        }
        if (name === 'lbuddy_launch') {
          const r = await _lb.launch({ index: args.index });
          if (!r || !r.ok) return 'lbuddy_launch failed: ' + (r && r.error || 'unknown') + '. Tip: register a launcher in Settings -> Buddy Launchers first.';
          return 'Launched ' + (r.launcher && r.launcher.label || 'app') + ' (pid ' + r.pid + '). Use lbuddy_list after ~1s to get the new hwnd, then lbuddy_snap it.';
        }
        if (name === 'lbuddy_read') {
          const r = await _lb.readTree({ hwnd: args.hwnd, limit: args.limit || 80 });
          if (!r || !r.ok) return 'lbuddy_read failed: ' + (r && r.error || 'unknown');
          if (!r.elements || !r.elements.length) return 'No interactable elements found for hwnd=' + args.hwnd;
          const lines = r.elements.slice(0, args.limit || 80).map(function(e){ return '  ' + (e.type||'?') + ' "' + (e.name||'') + '"' + (e.id ? ' #' + e.id : '') + ' @' + e.x + ',' + e.y + ' ' + e.w + 'x' + e.h; });
          return 'UIA tree for hwnd=' + args.hwnd + ' (' + r.count + ' elements):\n' + lines.join('\n');
        }
        if (name === 'lbuddy_type') {
          const r = await _lb.typeInto({ hwnd: args.hwnd, text: args.text, submit: !!args.submit });
          if (!r || !r.ok) return 'lbuddy_type failed: ' + (r && r.error || 'unknown');
          return 'Typed ' + r.chars + ' chars into hwnd=' + args.hwnd + (r.submitted ? ' (submitted)' : '');
        }
        if (name === 'lbuddy_click') {
          const r = await _lb.click({ hwnd: args.hwnd, match: args.match });
          if (!r || !r.ok) return 'lbuddy_click failed: ' + (r && r.error || 'unknown');
          return 'Clicked "' + args.match + '" in hwnd=' + args.hwnd + ' (via ' + (r.via || 'unknown') + ')';
        }
        if (name === 'lbuddy_screenshot') {
          // v8.9.38 — snap screenshot + TG forward so Jacob sees what BVC saw
          // SIGNED-BY: claude-cowork | DATE: 2026-04-30 | TASK: snap-harness upgrade
          const r = await _lb.screenshot({ hwnd: args.hwnd });
          if (!r || !r.ok) return 'lbuddy_screenshot failed: ' + (r && r.error || 'unknown');
          // Fire-and-forget TG photo forward
          try {
            const imgBuf = Buffer.from(r.base64, 'base64');
            const boundary = '----BVCSnap' + Date.now();
            const caption = args.caption || ('BVC snap — hwnd=' + args.hwnd + ' ' + r.width + 'x' + r.height);
            const body = Buffer.concat([
              Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n' + _getFeedbackTgChat() + '\r\n'),
              Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="caption"\r\n\r\n' + caption + '\r\n'),
              Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="photo"; filename="snap.png"\r\nContent-Type: image/png\r\n\r\n'),
              imgBuf,
              Buffer.from('\r\n--' + boundary + '--\r\n')
            ]);
            await new Promise(function(resolve) {
              const https = require('https');
              const req = https.request({
                hostname: 'api.telegram.org',
                path: '/bot' + (function(){ try { return JSON.parse(require('fs').readFileSync(require('path').join(require('electron').app.getPath('appData'), 'BigVik', 'vault', 'keys.json'), 'utf8'))._screenshot_tg_bot || ''; } catch(_) { return ''; } })() + '/sendPhoto',
                method: 'POST',
                headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Content-Length': body.length }
              }, function(resp) { resp.resume(); resolve(); });
              req.on('error', function() { resolve(); });
              req.write(body);
              req.end();
            });
          } catch (_) { /* fire-and-forget */ }
          return 'Screenshot captured for hwnd=' + args.hwnd + ' (' + r.width + 'x' + r.height + 'px). Sent to your TG DM.';
        }
        _lbLog('UNKNOWN_NAME', { available: ['lbuddy_list','lbuddy_snap','lbuddy_unsnap','lbuddy_launch','lbuddy_read','lbuddy_type','lbuddy_click','lbuddy_screenshot'] });
        return '[lbuddy_err] unknown lbuddy tool: ' + name + '. Log: vault/lbuddy.log';
      } catch (e) {
        _lbLog('DISPATCH_THROW', { message: e && e.message, stack: String(e && e.stack || '').slice(0,800) });
        return '[lbuddy_err] dispatch exception: ' + (e && e.message || e) + '. Log: vault/lbuddy.log';
      }
    }
    // v8.9.44 — calculator fix: port _safeCalc from renderer to bridge executor
    // SIGNED-BY: fzznt-cowork-20260501-b2c3d4e | DATE: 2026-05-01 | TASK: bvc-loop
    if (name === 'calculator') {
      try {
        const expr = String(args.expression || '');
        const _scTokens = expr.match(/(\d+\.?\d*|[+\-*/()%^])/g);
        if (!_scTokens) return 'Calc error: Invalid expression';
        let _scPos = 0;
        const _scPeek = () => _scTokens[_scPos];
        const _scConsume = () => _scTokens[_scPos++];
        function _scAtom() { if (_scPeek()==='('){_scConsume();const v=_scExpr();if(_scPeek()===')') _scConsume();return v;} const n=parseFloat(_scConsume());if(isNaN(n))throw new Error('Expected number');return n; }
        function _scUnary() { if(_scPeek()==='-'){_scConsume();return -_scUnary();} if(_scPeek()==='+'){_scConsume();return _scUnary();} return _scAtom(); }
        function _scPow() { const l=_scUnary();if(_scPeek()==='^'){_scConsume();return Math.pow(l,_scPow());}return l; }
        function _scTerm() { let l=_scPow();while(_scPeek()==='*'||_scPeek()==='/'||_scPeek()==='%'){const op=_scConsume();const r=_scPow();if(op==='*')l*=r;else if(op==='/'){if(r===0)throw new Error('Division by zero');l/=r;}else l%=r;}return l; }
        function _scExpr() { let l=_scTerm();while(_scPeek()==='+'||_scPeek()==='-'){const op=_scConsume();const r=_scTerm();l=op==='+'?l+r:l-r;}return l; }
        const result = _scExpr();
        if (_scPos < _scTokens.length) return 'Calc error: Unexpected token: ' + _scTokens[_scPos];
        return expr + ' = ' + result;
      } catch (e) { return 'Calc error: ' + e.message; }
    }
    return 'Unknown tool: ' + name;
  } catch (e) { return 'tool error: ' + e.message; }
}

// v8.3.119 — OAuth engine extracted to standalone plugin at app/plugins/oauth-engine.js.
// Load + register here. handleOAuthCallback becomes a thin shim that delegates to the plugin.
let _oauthEngineMod = null;
try {
  const oeEntry = path.join(__dirname, 'app', 'plugins', 'oauth-engine.js');
  if (fs.existsSync(oeEntry)) {
    _oauthEngineMod = require(oeEntry);
    // v8.3.121 fix: use literal 8477 — `const PORT` is declared later in main.js,
    // so referencing it at plugin-load time throws TDZ ("Cannot access 'PORT' before initialization").
    // This was the root cause of v8.3.120's regression to "No handler registered for 'oauth:providers'".
    _oauthEngineMod.register(ipcMain, {
      appDataDir: app.getPath('appData'),
      port: 8477,
      getMainWindow: () => mainWindow,
      log: (level, msg) => console.log('[oauth-engine:' + level + ']', msg),
      // v8.3.129 — lazy closure so XP bridge is reachable after its own require block runs below.
      fireXP: (action, meta) => { try { _fireXP(action, meta); } catch(_){} }
    });
    console.log('[oauth-engine] plugin registered — 4 IPC handlers');
  } else {
    console.warn('[oauth-engine] plugin file missing at ' + oeEntry);
  }
} catch (e) { console.warn('[oauth-engine] load failed:', e.message); console.warn('[oauth-engine] stack:', e.stack); }

// v8.3.127 — xp-bridge plugin (opt-in 1UP XP sync to stats.1upnetwork.xyz).
// Off by default. User toggles via IPC (future Settings UI) or editing xp-sync.json.
let _xpBridgeMod = null;
try {
  const xpEntry = path.join(__dirname, 'app', 'plugins', 'xp-bridge.js');
  if (fs.existsSync(xpEntry)) {
    _xpBridgeMod = require(xpEntry);
    _xpBridgeMod.register(ipcMain);
    console.log('[xp-bridge] plugin registered — enabled=' + _xpBridgeMod.isEnabled());
  }
} catch (e) { console.warn('[xp-bridge] load failed:', e.message); }

// tiny safe helper — fires event if opt-in enabled, swallows all errors
function _fireXP(action, meta) {
  if (!_xpBridgeMod) return;
  try { _xpBridgeMod.awardXP(action, meta).catch(() => {}); } catch (_) {}
}

// Shim kept for callers inside main.js (HTTP server). Delegates to plugin.
async function handleOAuthCallback(req, res, urlPath) {
  if (_oauthEngineMod && typeof _oauthEngineMod.handleCallback === 'function') {
    return _oauthEngineMod.handleCallback(req, res, urlPath);
  }
  res.writeHead(500); res.end('oauth engine not loaded');
}
// (inline OAuth engine removed in v8.3.119 — now loaded from app/plugins/oauth-engine.js)

async function handleBridgeRequest(req, res, urlPath) {
  // CORS for local calls (bridge is same-host but be safe)
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // Simple healthcheck — the bridge can ping this to see if the desktop backend is reachable.
  if (urlPath === '/bridge/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: require('./package.json').version, backend_ready: !!_getLlmKey('openai') }));
    return;
  }

  // v8.3.117 — OAuth engine was previously misnested inside this function (never registered at module load).
  // Moved to module top-level, search for "v8.3.101 — OAuth2 PKCE engine" comment marker.

  // v8.3.81 — /bridge/tool — single-tool executor for MCP server bridging.
  // Accepts POST { name, args } → runs one tool via _bridgeExecuteTool → returns { ok, result }.
  // Called by vik-mcp-server.js when Claude Desktop invokes a tool. No agent loop, just execute.
  // v8.3.107 — gated by app2app.exposeMcp toggle.
  if (urlPath === '/bridge/tool' && req.method === 'POST') {
    if (!_isMcpExposed()) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Vik MCP surface is turned off. Toggle it on in Big Vik Claw → Connections → App-to-App.' }));
      return;
    }
    // v8.3.114 — bridge auth
    const _auth1 = _bridgeAuthCheck(req);
    if (!_auth1.ok) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: _auth1.error })); return; }
    try {
      const body = await _readBody(req);
      const name = body && body.name;
      const args = (body && body.args) || {};
      if (!name) { res.writeHead(400); res.end(JSON.stringify({ ok: false, error: 'name required' })); return; }
      // v8.3.118 — broadcast external tool calls to renderer so user sees them
      const _startTs = Date.now();
      // v8.6.5 — ghost overlay for external MCP-driven tool calls so Jacob can see them.
      const _ghostTool = (active) => {
        try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('bridge:ghost', { active, mode: 'vik', reason: 'mcp-tool:' + name }); } catch (_) {}
      };
      _ghostTool(true);
      try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('bridge:tool_call', { name, args, source: 'mcp-external', startedAt: _startTs }); } catch(_){}
      const result = await _bridgeExecuteTool(name, args);
      try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('bridge:tool_result', { name, result: String(result).slice(0, 500), elapsedMs: Date.now() - _startTs, source: 'mcp-external' }); } catch(_){}
      _ghostTool(false);
      // v8.3.127 — XP award for tool call (opt-in)
      _fireXP('bvc.tool_call', { tool: name, source: 'mcp-external' });
      _fireXP('bvc.mcp_tool_from_external_client', { tool: name });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: String(result) }));
    } catch (e) {
      try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('bridge:ghost', { active: false, mode: 'vik', reason: 'mcp-tool:error' }); } catch (_) {}
      try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('bridge:tool_result', { name: (arguments[0]||{}).name || 'unknown', error: e.message, source: 'mcp-external' }); } catch(_){}
      res.writeHead(500); res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // v8.3.81 — /bridge/tools — list available tools for MCP server discovery
  // v8.3.107 — gated by app2app.exposeMcp toggle.
  if (urlPath === '/bridge/tools' && req.method === 'GET') {
    if (!_isMcpExposed()) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'MCP surface off' }));
      return;
    }
    // v8.3.114 — bridge auth
    const _auth2 = _bridgeAuthCheck(req);
    if (!_auth2.ok) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: _auth2.error })); return; }
    try {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // v8.3.118 — filter by connector enable state (task #36)
      res.end(JSON.stringify({ ok: true, tools: _filterBridgeTools().map(t => t.function) }));
    } catch (e) {
      res.writeHead(500); res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // v8.9.18 -- /bus/events SSE stream. External processes subscribe via EventSource.
  // Query params:  ?channel=foo.*  (optional prefix filter, default *)
  //                ?since=<seq>    (optional replay from ring buffer)
  // Auth: same bridge token as /bridge/ask (x-vik-token header or ?token= query).
  if (urlPath === '/bus/events' && req.method === 'GET') {
    const _authEv = _bridgeAuthCheck(req);
    if (!_authEv.ok) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: _authEv.error })); return; }
    try {
      const _url = require('url').parse(req.url, true);
      const chFilter = String((_url.query && _url.query.channel) || '*');
      const sinceSeq = Number((_url.query && _url.query.since) || 0);
      const _bpath = path.join(__dirname, 'app', 'plugins', 'vik-bus.js');
      if (!fs.existsSync(_bpath)) { res.writeHead(503); res.end(JSON.stringify({ ok: false, error: 'bus not loaded' })); return; }
      const _bus = require(_bpath);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write(': connected\n\n');

      // Replay from ring buffer if since=<seq> provided
      if (sinceSeq > 0) {
        try {
          const tail = _bus.tail(500) || [];
          for (const e of tail) {
            if (e.seq > sinceSeq && _busMatches(chFilter, e.channel)) {
              res.write('id: ' + e.seq + '\n');
              res.write('event: ' + e.channel + '\n');
              res.write('data: ' + JSON.stringify(e) + '\n\n');
            }
          }
        } catch (_) {}
      }

      // Live subscribe
      const unsub = _bus.subscribe(chFilter === '*' ? '*' : chFilter, (payload, entry) => {
        try {
          res.write('id: ' + entry.seq + '\n');
          res.write('event: ' + entry.channel + '\n');
          res.write('data: ' + JSON.stringify({ seq: entry.seq, channel: entry.channel, payload: entry.payload, postedAt: entry.postedAt }) + '\n\n');
        } catch (_) {}
      });
      // Heartbeat comment every 20s to keep connection alive
      const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch (_) {} }, 20000);
      req.on('close', () => { try { unsub(); } catch (_) {} clearInterval(hb); });
      return;
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ ok: false, error: e.message })); return; }
  }

  // v8.9.18 -- /bus/tail HTTP snapshot (for pollers without SSE support)
  if (urlPath === '/bus/tail' && req.method === 'GET') {
    const _authT = _bridgeAuthCheck(req);
    if (!_authT.ok) { res.writeHead(401); res.end(JSON.stringify({ ok: false, error: _authT.error })); return; }
    try {
      const _url = require('url').parse(req.url, true);
      const n = Math.max(1, Math.min(500, Number((_url.query && _url.query.n) || 50)));
      const chFilter = String((_url.query && _url.query.channel) || '');
      const _bus = require(path.join(__dirname, 'app', 'plugins', 'vik-bus.js'));
      let entries = _bus.tail(n) || [];
      if (chFilter) entries = entries.filter(e => _busMatches(chFilter, e.channel));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, entries }));
      return;
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ ok: false, error: e.message })); return; }
  }

  if (urlPath === '/bridge/ask' && req.method === 'POST') {
    // v8.3.114 — bridge auth (applies to mobile + external MCP clients alike)
    const _authAsk = _bridgeAuthCheck(req);
    if (!_authAsk.ok) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: _authAsk.error })); return; }
    // v8.9.13 -- #117 pre-LLM plugin hook. Peek body, fire bridge.message.incoming,
    // try bridge.message.route (request/reply, 500ms) for interception.
    try {
      const _peekBody = await _readBody(req).catch(() => null);
      if (_peekBody) {
        req._cachedBody = _peekBody;
        // v8.9.104 -- build-mode short-circuit. MVC v2.0.7+ build sessions get
        // a dedicated handler with NO tools, build sys prompt, and bumped
        // max_tokens. Bypasses the chat tool-loop entirely. Chat-mode requests
        // (Vik persona, lbuddy, social_post_now, etc.) fall through unchanged.
        if (_isBuildModeRequest(_peekBody)) {
          await _handleBuildAsk(req, res, _peekBody);
          return;
        }
        const _peekMsg = String(_peekBody.message || '').trim();
        _busPost('bridge.message.incoming', { message: _peekMsg, history_len: (_peekBody.history || []).length, at: Date.now() });
        const intercept = await _busRequestInterceptor('bridge.message.route', { message: _peekMsg, history: _peekBody.history || [] }, 500);
        if (intercept && intercept.ok && typeof intercept.reply === 'string') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, reply: intercept.reply, via: intercept.via || 'plugin:bridge.message.route', tool_calls: intercept.tool_calls || [] }));
          return;
        }
        // lattice-context: build semantic frames before LLM call
        _currentLatticeCtx = '';
        if (_latticeCtxMod && _peekMsg) {
          try { _currentLatticeCtx = (await _latticeCtxMod.buildContext(_peekMsg)) || ''; } catch (_) {}
        }
      }
    } catch (_) { /* fall through to LLM path */ }
    // v8.3.114 — useClaudeApi routing. When the flag is on, short-circuit into the Claude
    // API path (full tool-use loop against api.anthropic.com). When off, fall through to
    // the existing OpenAI loop below.
    // v8.9.20 -- ask model-router first; fall back to app2App flag
    // v8.9.57 (2026-05-03 kizi directive: bots use ollama only). Hint flipped from
    // 'anthropic' to 'ollama' so paid APIs are never the default for /bridge/ask.
    let _useClaude;
    const _mrPick = _modelRouterPick('ollama');
    if (_mrPick === 'openai') {
      _useClaude = false;  // router says anthropic cooling down, use openai
      console.log('[bridge/ask] model-router -> openai (anthropic unavailable)');
    } else if (_mrPick === 'anthropic') {
      _useClaude = true;
      console.log('[bridge/ask] model-router -> anthropic (healthy)');
    } else {
      _useClaude = _app2AppMod ? _app2AppMod.useClaudeApi() : false;
    }
    // v8.9.34 -- Ollama tool-call branch (parity with anthropic + openai). When
    // model-router elects 'ollama', call the localhost:11434 OpenAI-compat endpoint
    // via the ollama-tool-loop plugin and return; otherwise fall through to the
    // existing _useClaude / openai paths.
    if (_mrPick === 'ollama') {
      try {
        const ollamaPlugin = require('./app/plugins/ollama-tool-loop.js');
        const cfg = (_app2AppMod && typeof _app2AppMod.load === 'function') ? _app2AppMod.load() : {};
        const body = await _readBody(req);
        const message = String((body && body.message) || '').trim();
        const history = Array.isArray(body && body.history) ? body.history : [];
        if (!message) { res.writeHead(400); res.end(JSON.stringify({ ok: false, error: 'message required' })); return; }
        console.log('[bridge/ask] model-router -> ollama (' + (cfg.ollamaModel || 'qwen2.5:7b-instruct') + ')');
        const r = await ollamaPlugin.askWithTools(message, history, {
          model: cfg.ollamaModel || 'qwen2.5:7b-instruct',
          sysPrompt: _currentLatticeCtx ? _currentLatticeCtx + '\n\n' + _VIK_SYS_PROMPT : _VIK_SYS_PROMPT,
          tools: _filterBridgeTools(),
          executor: _bridgeExecuteTool
        });
        res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(r));
      } catch (e) {
        try { res.writeHead(500); res.end(JSON.stringify({ ok: false, error: 'ollama path: ' + e.message })); } catch (_) {}
      }
      return;
    }
    if (_useClaude) {
      try {
        const body = await _readBody(req);
        const message = String((body && body.message) || '').trim();
        const history = Array.isArray(body && body.history) ? body.history : [];
        if (!message) { res.writeHead(400); res.end(JSON.stringify({ ok: false, error: 'message required' })); return; }
        const r = await _askClaudeWithTools(message, history);
        res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(r));
      } catch (e) {
        res.writeHead(500); res.end(JSON.stringify({ ok: false, error: 'claude path: ' + e.message }));
      }
      return;
    }
    // v8.3.63 — ghost overlay signaling. v8.3.64 — bulletproofed with try/finally so early returns can't leak.
    // v8.9.106 (f52afca) — _ghostFired pattern verified safe (set on same line as fire).
    const _ghost = (active, mode) => {
      try {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('bridge:ghost', { active, mode: mode || 'vik' });
        }
      } catch (_) {}
    };
    let _ghostFired = false;
    try {
      const body = await _readBody(req);
      const message = String((body && body.message) || '').trim();
      const history = Array.isArray(body && body.history) ? body.history : [];
      const chatId = body && body.chat_id;
      if (!message) { res.writeHead(400); res.end(JSON.stringify({ ok: false, error: 'message required' })); return; }

      const key = _getLlmKey('openai');
      if (!key) { res.writeHead(503); res.end(JSON.stringify({ ok: false, error: 'no OpenAI key in vault — set it in BigVik Claw settings first' })); return; }

      _ghost(true, 'vik'); _ghostFired = true; // default Vik ghost from the moment the call starts

      // v8.3.61 — Tool-enabled agent loop. Up to 6 rounds of tool calls.
      const msgs = [{ role: 'system', content: _currentLatticeCtx ? _currentLatticeCtx + '\n\n' + _VIK_SYS_PROMPT : _VIK_SYS_PROMPT }];
      for (const h of history) {
        if (h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string') {
          msgs.push({ role: h.role, content: h.content });
        }
      }
      if (!msgs.find(m => m.role === 'user' && m.content === message)) {
        msgs.push({ role: 'user', content: message });
      }

      const MAX_ROUNDS = 6;
      const toolCallsLog = [];
      let finalReply = '';
      let lastRateLimit = null; // v8.8.10 -- tracked across rounds for salvage-path message
      const startTime = Date.now();
      const MAX_TOTAL_MS = 90 * 1000; // bridge calls shouldn't run longer than 90s

      for (let round = 0; round < MAX_ROUNDS; round++) {
        if (Date.now() - startTime > MAX_TOTAL_MS) {
          finalReply = '[bridge timeout: agent took too long]';
          break;
        }
        const reqBody = JSON.stringify({
          model: 'gpt-4o-mini',
          messages: _compactMessages(_healOrphanToolCalls(msgs)),  // v8.9.23 -- heal before compact so orphans never reach OpenAI
          tools: _filterBridgeTools(),  // v8.3.118 — task #36
          tool_choice: 'auto',
          max_tokens: 1024
        });
        const opts = {
          method: 'POST', hostname: 'api.openai.com', path: '/v1/chat/completions', port: 443,
          headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(reqBody) },
          timeout: 60000
        };
        const r = await _httpsJson(opts, reqBody);
        // v8.3.62 + v8.8.10 -- rate-limit retry with Retry-After honoring
        if (r.status === 429 || r.status === 503) {
          const ra = (r.headers && (r.headers['retry-after'] || r.headers['Retry-After'])) || null;
          const raMs = ra ? Math.min(15000, Math.max(1000, Number(ra) * 1000 || 0)) : 0;
          const waitMs = raMs > 0 ? raMs : Math.min(15000, 2000 * Math.pow(2, round));
          lastRateLimit = { status: r.status, wait_ms: waitMs, retry_after_hdr: ra };
          console.log('[bridge/ask] rate-limit ' + r.status + ' round=' + round + ' wait=' + (waitMs/1000) + 's retry-after=' + ra);
          await new Promise((r2) => setTimeout(r2, waitMs));
          continue; // retry same round (doesn't use tool)
        }
        // v8.9.11 -- record LLM spend
        try {
          if (_budgetMod && r.status === 200 && r.body && r.body.usage) {
            _budgetMod.record('openai', r.body.usage.prompt_tokens || 0, r.body.usage.completion_tokens || 0, 1);
          }
        } catch (_) {}
        // v8.9.13 -- #117 api.call.complete
        try { _apiCallComplete('openai', r.status, r.body && r.body.usage, 0, r.status !== 200 ? _classifyLlmErr(r.status, r.body).error_class : null); } catch (_) {}
        if (r.status !== 200) {
          const cls = _classifyLlmErr(r.status, r.body);
          res.writeHead(502); res.end(JSON.stringify({ ok: false, error: 'OpenAI ' + r.status + ': ' + JSON.stringify(r.body).slice(0, 300), error_class: cls.error_class, hint: cls.hint })); return;
        }
        lastRateLimit = null;
        const choice = r.body && r.body.choices && r.body.choices[0];
        const asst = choice && choice.message;
        if (!asst) { finalReply = '[empty reply]'; break; }

        // If the model called tools, execute and loop
        if (asst.tool_calls && asst.tool_calls.length) {
          msgs.push({ role: 'assistant', content: asst.content || '', tool_calls: asst.tool_calls });
          for (const tc of asst.tool_calls) {
            const fn = tc.function && tc.function.name;
            let fnArgs = {};
            try { fnArgs = JSON.parse(tc.function.arguments || '{}'); } catch (_) {}
            console.log('[bridge/ask] round ' + round + ' tool=' + fn + ' args=' + JSON.stringify(fnArgs).slice(0,120));
            // v8.3.63 — switch ghost to Viki variant when a Viki-owned tool runs
            if (/^(social_|scheduler_|brandcards)/.test(fn || '') || fn === 'telegram_send_to_chat') _ghost(true, 'viki'); // v8.8.12 -- tg cowork is Viki-owned
            // v8.9.23 -- never let a tool exception produce an orphan tool_call.
            // Always push SOMETHING as the tool result so next OpenAI round has a
            // matching role:'tool' entry for every tool_call_id.
            let toolResult;
            try {
              toolResult = await _bridgeExecuteTool(fn, fnArgs);
            } catch (eTool) {
              toolResult = '[tool error: ' + (eTool && eTool.message ? eTool.message : String(eTool)).slice(0, 200) + ']';
              console.warn('[bridge/ask] tool threw:', fn, '->', toolResult);
            }
            toolCallsLog.push({ name: fn, args: fnArgs, result: String(toolResult).slice(0, 300) });
            msgs.push({ role: 'tool', tool_call_id: tc.id, content: String(toolResult) });
          }
          continue; // back into OpenAI with tool results
        }

        // No tool calls → final answer
        finalReply = asst.content || '[empty reply]';
        break;
      }

      // v8.3.131 — salvage reply if loop exhausted without final text
      if (!finalReply) {
        const lastAsstWithText = [...msgs].reverse().find(m => m.role === 'assistant' && m.content && typeof m.content === 'string' && m.content.trim().length > 0);
        if (lastAsstWithText) {
          finalReply = lastAsstWithText.content;
        } else if (toolCallsLog.length > 0) {
          finalReply = '[bridge: agent ran ' + toolCallsLog.length + ' tool call(s) but never produced a final text answer. Try rephrasing or ask for a summary of results.]';
        } else if (lastRateLimit) {
          // v8.8.10 -- last HTTP attempt was 429/503; explicit rate-limit reason
          const secs = Math.round((lastRateLimit.wait_ms || 5000) / 1000);
          finalReply = '[rate-limited, retry in ' + secs + 's]';
        } else {
          finalReply = '[bridge: no response from model — check OpenAI key / rate limits]';
        }
      }
      console.log('[bridge/ask] chat=' + chatId + ' rounds=' + toolCallsLog.length + ' in=' + message.slice(0,50) + ' out=' + finalReply.slice(0,50));
      // v8.3.127 — XP award for chat turn + tool calls (opt-in)
      _fireXP('bvc.chat_sent', { chat_id: chatId, tool_calls: toolCallsLog.length });
      for (const tc of toolCallsLog) { _fireXP('bvc.tool_call', { tool: tc && tc.name ? tc.name : 'unknown', source: 'agent-loop' }); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, reply: finalReply, tool_calls: toolCallsLog }));
    } catch (e) {
      console.warn('[bridge/ask] error:', e.message);
      try { res.writeHead(500); res.end(JSON.stringify({ ok: false, error: e.message })); } catch(_){}
    } finally {
      // v8.3.64 — finally block GUARANTEES the ghost goes down no matter what path we exited through.
      // Previously a 502/early-return could leak the ghost and leave it permanently visible.
      if (_ghostFired) _ghost(false);
    }
    return;
  }

  res.writeHead(404); res.end(JSON.stringify({ ok: false, error: 'bridge: unknown route ' + urlPath }));
}

// v8.3.57 — Connector Registry. Seeded from connectors-seed.json, runtime state at %APPDATA%/BigVik/vault/connectors.json.
function _connectorsPaths() {
  const runtimeFile = path.join(app.getPath('appData'), 'BigVik', 'vault', 'connectors.json');
  const seedFile = path.join(__dirname, 'connectors-seed.json');
  return { runtimeFile, seedFile };
}
function _loadConnectors() {
  const { runtimeFile, seedFile } = _connectorsPaths();
  let seed = { connectors: [] };
  try { if (fs.existsSync(seedFile)) seed = JSON.parse(fs.readFileSync(seedFile, 'utf8')); } catch (_) {}
  let runtime = { enabled: {}, configs: {} };
  try { if (fs.existsSync(runtimeFile)) runtime = JSON.parse(fs.readFileSync(runtimeFile, 'utf8')); } catch (_) {}
  // Telegram bridge auto-detects config presence
  const tgCfg = path.join(app.getPath('appData'), 'BigVik', 'vault', 'vik-tg-bridge.json');
  const tgInstalled = fs.existsSync(tgCfg);
  const list = (seed.connectors || []).map((c) => ({
    ...c,
    enabled: !!runtime.enabled[c.id],
    installed: c.id === 'telegram-bridge' ? tgInstalled : !!runtime.enabled[c.id]
  }));
  return { list, runtime, version: seed.version || 1 };
}
function _saveConnectorsRuntime(runtime) {
  const { runtimeFile } = _connectorsPaths();
  const dir = path.dirname(runtimeFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(runtimeFile, JSON.stringify(runtime, null, 2));
}

// v8.3.118 — filter _BRIDGE_TOOLS by connector enable state (task #36).
// Build a tool-name → connector-id map from connectors-seed.json's `tools` array.
// Returns a predicate isToolEnabled(toolName) that returns true unless the owning
// connector is explicitly disabled (runtime.enabled[connectorId] === false).
// Tools with no connector mapping (core built-ins: social_post_now, scheduler_*, fs_*, get_datetime, brandcards_list) stay always-enabled.
function _toolEnabledPredicate() {
  try {
    const { list, runtime } = _loadConnectors();
    const enabledMap = (runtime && runtime.enabled) || {};
    const toolToConnector = {};
    for (const c of (list || [])) {
      if (!Array.isArray(c.tools)) continue;
      for (const t of c.tools) toolToConnector[t] = c.id;
    }
    return function (toolName) {
      const connId = toolToConnector[toolName];
      if (!connId) return true;                   // no connector mapping → always on
      return enabledMap[connId] !== false;        // undefined/true = on, explicit false = off
    };
  } catch (_) {
    return function () { return true; };          // fail-open on error
  }
}

// v8.9.0 (SIMLINK) — plugins can contribute bridge tools via getBridgeTools().
// Populated in the plugin-load block below. Filtering runs over the merged array.
let _bridgePluginTools = [];
let _bridgePluginExecutors = {};

function _filterBridgeTools() {
  const isOn = _toolEnabledPredicate();
  const merged = _BRIDGE_TOOLS.concat(_bridgePluginTools || []);
  // de-dupe by tool name — last-write wins so plugins can intentionally override
  // a built-in (rare, but useful for staged migrations).
  const seen = new Set();
  const out = [];
  for (let i = merged.length - 1; i >= 0; i--) {
    const n = merged[i] && merged[i].function && merged[i].function.name;
    if (!n || seen.has(n)) continue;
    seen.add(n);
    out.unshift(merged[i]);
  }
  return out.filter((t) => isOn(t.function.name));
}

// v8.3.118 — history compaction (task #30). Large tool results (code blobs, file dumps)
// balloon the token count on every subsequent turn and trip TPM rate limits. This
// helper walks a messages array and returns a shallow copy where any tool_result with
// content length > THRESHOLD is collapsed to a short summary. The MOST RECENT round's
// tool results stay full (model may still need them); older rounds get elided.
// v8.9.23 -- heal orphan tool_calls. Call BEFORE any LLM send. If an assistant
// message has tool_calls[] whose ids lack a matching role:'tool' follow-up,
// inject a synthetic tool result so the provider API does not reject the batch
// with 'tool_use ids were found without tool_result blocks'.
function _healOrphanToolCalls(messages) {
  if (!Array.isArray(messages)) return messages;
  const out = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    out.push(m);
    if (m && m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      // Collect all tool_call_ids that DO appear as role:'tool' anywhere after i
      const seen = new Set();
      for (let j = i + 1; j < messages.length; j++) {
        const n = messages[j];
        if (n && n.role === 'tool' && n.tool_call_id) seen.add(n.tool_call_id);
        // Stop scanning when we hit the next assistant turn -- tool results
        // must appear before the next assistant message.
        if (n && n.role === 'assistant') break;
      }
      // Immediately after this assistant msg, fill any orphans
      for (const tc of m.tool_calls) {
        if (!tc || !tc.id || seen.has(tc.id)) continue;
        out.push({ role: 'tool', tool_call_id: tc.id, content: '[tool result missing -- healed by _healOrphanToolCalls]' });
      }
    }
  }
  return out;
}

function _compactMessages(messages, opts) {
  try {
    if (!Array.isArray(messages) || messages.length < 4) return messages; // nothing to save yet
    const threshold = (opts && opts.threshold) || 2000;
    const keepLast = (opts && opts.keepLast) || 1; // how many recent tool_use/result pairs to leave intact
    // Walk backwards, keep the last `keepLast` tool-result messages untouched, compact earlier ones.
    let toolResultsSeen = 0;
    const out = messages.slice();  // shallow copy
    for (let i = out.length - 1; i >= 0; i--) {
      const m = out[i];
      if (!m || m.role !== 'user' || !Array.isArray(m.content)) continue;
      const hasToolResult = m.content.some((b) => b && b.type === 'tool_result');
      if (!hasToolResult) continue;
      toolResultsSeen++;
      if (toolResultsSeen <= keepLast) continue;
      // Compact: replace long tool_result.content with stub
      const compactedContent = m.content.map((b) => {
        if (b && b.type === 'tool_result' && typeof b.content === 'string' && b.content.length > threshold) {
          return { ...b, content: '[elided — large tool result, ' + b.content.length + ' chars]\n' + b.content.slice(0, 200) + '...' };
        }
        return b;
      });
      out[i] = { ...m, content: compactedContent };
    }
    return out;
  } catch (_) { return messages; }
}
// v8.3.76-78 — CONNECTOR HANDLERS. Each connector gets IPC handlers for its actions.
// Uses keys from vault + runtime.configs. All connectors fail soft with a clear reason
// when keys/config missing, so agent gets a useful message instead of a crash.

function _connCfg(id) {
  try {
    const { runtime } = _loadConnectors();
    return (runtime && runtime.configs && runtime.configs[id]) || {};
  } catch (_) { return {}; }
}

// ── chatgpt-cowork ──
ipcMain.handle('conn:chatgpt:ask', async (_, { prompt, model, max_tokens }) => {
  const key = _getLlmKey('openai');
  if (!key) return { ok: false, error: 'chatgpt-cowork: no OpenAI key in vault' };
  const body = JSON.stringify({
    model: model || 'gpt-4o-mini',
    messages: [
      { role: 'system', content: 'You are a peer consultant called by another AI agent (Vik). Give your honest second opinion concisely. If you disagree, say so. If you agree, confirm briefly. Stay under 400 words.' },
      { role: 'user', content: String(prompt || '') }
    ],
    max_tokens: max_tokens || 600
  });
  try {
    const r = await _httpsJson({
      method: 'POST', hostname: 'api.openai.com', path: '/v1/chat/completions', port: 443,
      headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, body);
    if (r.status !== 200) { const cls = _classifyLlmErr(r.status, r.body); return { ok: false, error: 'OpenAI ' + r.status + ': ' + JSON.stringify(r.body).slice(0, 200), error_class: cls.error_class, hint: cls.hint }; }
    return { ok: true, reply: r.body.choices[0].message.content };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ── claude-cowork ──
ipcMain.handle('conn:claude:ask', async (_, { prompt, model, max_tokens }) => {
  const key = _getLlmKey('anthropic');
  if (!key) return { ok: false, error: 'claude-cowork: no Anthropic key in vault' };
  const body = JSON.stringify({
    model: model || 'claude-3-5-sonnet-20241022',
    system: 'You are a peer consultant called by another AI agent (Vik). Give your honest second opinion concisely. If you disagree, say so. If you agree, confirm briefly. Stay under 400 words.',
    messages: [{ role: 'user', content: String(prompt || '') }],
    max_tokens: max_tokens || 600
  });
  try {
    const r = await _httpsJson({
      method: 'POST', hostname: 'api.anthropic.com', path: '/v1/messages', port: 443,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, body);
    if (r.status !== 200) return { ok: false, error: 'Anthropic ' + r.status + ': ' + JSON.stringify(r.body).slice(0, 200) };
    return { ok: true, reply: r.body.content[0].text };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ── notion ──
ipcMain.handle('conn:notion:search', async (_, { query }) => {
  const cfg = _connCfg('notion');
  const token = cfg.integration_token || cfg.api_key;
  if (!token) return { ok: false, error: 'notion: no integration_token in connector config' };
  const body = JSON.stringify({ query: String(query || ''), page_size: 10 });
  try {
    const r = await _httpsJson({
      method: 'POST', hostname: 'api.notion.com', path: '/v1/search', port: 443,
      headers: { 'Authorization': 'Bearer ' + token, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, body);
    if (r.status !== 200) return { ok: false, error: 'Notion ' + r.status + ': ' + JSON.stringify(r.body).slice(0, 200) };
    const results = (r.body.results || []).map(p => ({
      id: p.id, type: p.object,
      title: (p.properties && Object.values(p.properties).find(v => v.type === 'title')?.title?.[0]?.plain_text) || p.title?.[0]?.plain_text || '(untitled)',
      url: p.url
    }));
    return { ok: true, results };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ── linear ──
ipcMain.handle('conn:linear:issues', async (_, { team_key, state }) => {
  const cfg = _connCfg('linear');
  const key = cfg.api_key;
  if (!key) return { ok: false, error: 'linear: no api_key in connector config' };
  const gql = `query { issues(first: 20${team_key ? ', filter: { team: { key: { eq: "' + team_key + '" } } }' : ''}) { nodes { id identifier title state { name } assignee { name } url } } }`;
  const body = JSON.stringify({ query: gql });
  try {
    const r = await _httpsJson({
      method: 'POST', hostname: 'api.linear.app', path: '/graphql', port: 443,
      headers: { 'Authorization': key, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, body);
    if (r.status !== 200) return { ok: false, error: 'Linear ' + r.status + ': ' + JSON.stringify(r.body).slice(0, 200) };
    const issues = ((r.body.data && r.body.data.issues && r.body.data.issues.nodes) || []).map(i => ({
      id: i.identifier, title: i.title, state: i.state && i.state.name, assignee: i.assignee && i.assignee.name, url: i.url
    }));
    return { ok: true, issues };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ── github ──
ipcMain.handle('conn:github:repos', async () => {
  const cfg = _connCfg('github');
  const token = cfg.pat || cfg.token || cfg.api_key;
  if (!token) return { ok: false, error: 'github: no PAT in connector config' };
  try {
    const r = await _httpsJson({
      method: 'GET', hostname: 'api.github.com', path: '/user/repos?per_page=30&sort=updated', port: 443,
      headers: { 'Authorization': 'token ' + token, 'User-Agent': 'BigVikClaw', 'Accept': 'application/vnd.github.v3+json' }
    });
    if (r.status !== 200) return { ok: false, error: 'GitHub ' + r.status + ': ' + JSON.stringify(r.body).slice(0, 200) };
    const repos = (Array.isArray(r.body) ? r.body : []).map(x => ({ name: x.full_name, desc: x.description, stars: x.stargazers_count, url: x.html_url, updated: x.updated_at }));
    return { ok: true, repos };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('conn:github:issues', async (_, { repo }) => {
  const cfg = _connCfg('github');
  const token = cfg.pat || cfg.token || cfg.api_key;
  if (!token) return { ok: false, error: 'github: no PAT in connector config' };
  if (!repo) return { ok: false, error: 'github: repo required (owner/name)' };
  try {
    const r = await _httpsJson({
      method: 'GET', hostname: 'api.github.com', path: '/repos/' + repo + '/issues?state=open&per_page=20', port: 443,
      headers: { 'Authorization': 'token ' + token, 'User-Agent': 'BigVikClaw', 'Accept': 'application/vnd.github.v3+json' }
    });
    if (r.status !== 200) return { ok: false, error: 'GitHub ' + r.status + ': ' + JSON.stringify(r.body).slice(0, 200) };
    const issues = (Array.isArray(r.body) ? r.body : []).map(x => ({ number: x.number, title: x.title, url: x.html_url, user: x.user && x.user.login, labels: (x.labels || []).map(l => l.name) }));
    return { ok: true, issues };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ── vercel ──
ipcMain.handle('conn:vercel:projects', async () => {
  const cfg = _connCfg('vercel');
  const token = cfg.token || cfg.api_key;
  if (!token) return { ok: false, error: 'vercel: no token in connector config' };
  try {
    const r = await _httpsJson({
      method: 'GET', hostname: 'api.vercel.com', path: '/v9/projects?limit=20', port: 443,
      headers: { 'Authorization': 'Bearer ' + token }
    });
    if (r.status !== 200) return { ok: false, error: 'Vercel ' + r.status + ': ' + JSON.stringify(r.body).slice(0, 200) };
    const projects = ((r.body && r.body.projects) || []).map(p => ({ id: p.id, name: p.name, framework: p.framework, updatedAt: p.updatedAt }));
    return { ok: true, projects };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('conn:vercel:deployments', async (_, { project }) => {
  const cfg = _connCfg('vercel');
  const token = cfg.token || cfg.api_key;
  if (!token) return { ok: false, error: 'vercel: no token' };
  try {
    const q = project ? ('?projectId=' + encodeURIComponent(project) + '&limit=10') : '?limit=10';
    const r = await _httpsJson({
      method: 'GET', hostname: 'api.vercel.com', path: '/v6/deployments' + q, port: 443,
      headers: { 'Authorization': 'Bearer ' + token }
    });
    if (r.status !== 200) return { ok: false, error: 'Vercel ' + r.status };
    const deployments = ((r.body && r.body.deployments) || []).map(d => ({ uid: d.uid, url: d.url, state: d.state, created: d.created }));
    return { ok: true, deployments };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ── figma ──
ipcMain.handle('conn:figma:file', async (_, { file_key }) => {
  const cfg = _connCfg('figma');
  const token = cfg.access_token || cfg.token;
  if (!token) return { ok: false, error: 'figma: no access_token in connector config' };
  if (!file_key) return { ok: false, error: 'figma: file_key required' };
  try {
    const r = await _httpsJson({
      method: 'GET', hostname: 'api.figma.com', path: '/v1/files/' + file_key + '?depth=1', port: 443,
      headers: { 'X-Figma-Token': token }
    });
    if (r.status !== 200) return { ok: false, error: 'Figma ' + r.status + ': ' + JSON.stringify(r.body).slice(0, 200) };
    return { ok: true, name: r.body.name, lastModified: r.body.lastModified, pages: ((r.body.document && r.body.document.children) || []).map(p => ({ id: p.id, name: p.name })) };
  } catch (e) { return { ok: false, error: e.message }; }
});

// v8.3.68 — Preview popout window. Opens a second BrowserWindow loading the same index.html
// with ?popout=preview. The renderer detects the flag and hides everything except the preview pane.
// State sync between windows uses BroadcastChannel (same-origin, browser-native).
const _popoutWindows = new Set();
ipcMain.handle('preview:popout', async () => {
  try {
    // v8.3.75 — only ONE popout allowed. If one exists, focus it and bail.
    if (_popoutWindows.size > 0) {
      for (const w of _popoutWindows) {
        if (!w.isDestroyed()) { try { w.focus(); w.show(); } catch(_){} return { ok: true, already: true }; }
      }
      _popoutWindows.clear();
    }
    const { BrowserWindow } = require('electron');
    const win = new BrowserWindow({
      width: 500, height: 700, title: 'Big Vik — Preview',
      parent: mainWindow || undefined,   // v8.3.75 — child of main window → always above parent, not above Desktop
      backgroundColor: '#07070d',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        sandbox: false
      }
    });
    win.setMenu(null);
    win.loadURL('http://localhost:' + PORT + '/index.html?popout=preview&theater=1&_=' + Date.now());
    _popoutWindows.add(win);
    win.on('closed', () => { _popoutWindows.delete(win); });
    return { ok: true };
  } catch (e) { return { ok: false, reason: e.message }; }
});

ipcMain.handle('connectors:list', async () => {
  try { return { ok: true, ...(_loadConnectors()) }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('connectors:enable', async (_, id, on) => {
  try {
    const { runtime } = _loadConnectors();
    runtime.enabled = runtime.enabled || {};
    runtime.enabled[id] = !!on;
    _saveConnectorsRuntime(runtime);
    return { ok: true, id, enabled: !!on };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('connectors:config', async (_, id, patch) => {
  try {
    const { runtime } = _loadConnectors();
    runtime.configs = runtime.configs || {};
    runtime.configs[id] = Object.assign({}, runtime.configs[id] || {}, patch || {});
    _saveConnectorsRuntime(runtime);
    return { ok: true, id, config: runtime.configs[id] };
  } catch (e) { return { ok: false, error: e.message }; }
});

// v8.3.71 — Connector spawn / kill / auto_start
// v8.9.75 — spawn/kill rewritten to match auto-spawn split-bridge pattern:
//   • Correct standalone path (BVC PLUGINS, not old Desktop\social-vik\)
//   • Spawns BOTH primary + cowork bridges (same as auto-spawn on boot)
//   • Kills BOTH via pid-files so no orphan cowork bot lingers after Stop
//   • Pre-kill orphans via wmic before spawning to prevent Telegram 409
ipcMain.handle('connectors:spawn', async (_, id) => {
  try {
    if (_connectorPids[id]) return { ok: true, already: true, pid: _connectorPids[id] };
    if (id !== 'telegram-bridge') return { ok: false, reason: 'no spawn handler for connector ' + id };
    const embeddedBridge = path.join(__dirname, 'app', 'plugins', 'social-vik', 'bridge', 'vik-tg-bridge.js');
    const standaloneBridge = 'C:\\Users\\Jacob\\Desktop\\BVC PLUGINS\\social-vik\\bridge\\vik-tg-bridge.js';
    const entry = fs.existsSync(standaloneBridge) ? standaloneBridge : embeddedBridge;
    if (!fs.existsSync(entry)) return { ok: false, reason: 'bridge entry missing: ' + entry };
    // Kill any orphaned bridge pollers before spawning to prevent Telegram 409
    try {
      const { execSync } = require('child_process');
      if (process.platform === 'win32') {
        const raw = execSync('wmic process where "Name=\'node.exe\'" get ProcessId,CommandLine /format:csv', { encoding: 'utf8', windowsHide: true });
        raw.split(/\r?\n/).filter(Boolean).forEach(function(line) {
          if (!/vik-tg-bridge\.js/i.test(line)) return;
          const parts = line.split(',');
          const pid = parts[parts.length - 1].trim();
          if (pid && /^\d+$/.test(pid)) {
            try { execSync('taskkill /F /PID ' + pid, { windowsHide: true }); } catch (_) {}
          }
        });
      }
    } catch (_eOrphan) {}
    const { spawn: _spawn } = require('child_process');
    const vaultDir = path.join(app.getPath('appData'), 'BigVik', 'vault');
    // Primary bridge
    const primaryPidPath = path.join(vaultDir, 'vik-tg-bridge-primary.pid');
    const primary = _spawn('node', [entry], { detached: false, stdio: 'pipe' });
    primary.stdout.on('data', (d) => console.log('[bridge:primary]', d.toString().trim()));
    primary.stderr.on('data', (d) => console.warn('[bridge:primary:err]', d.toString().trim()));
    primary.on('exit', (code) => {
      console.log('[bridge:primary] exited code=' + code);
      delete _connectorPids[id];
      try { if (fs.existsSync(primaryPidPath)) { const cur = parseInt(String(fs.readFileSync(primaryPidPath,'utf8')).trim(),10); if (cur === primary.pid) fs.unlinkSync(primaryPidPath); } } catch (_) {}
    });
    try { fs.writeFileSync(primaryPidPath, String(primary.pid), 'utf8'); } catch (_) {}
    _connectorPids[id] = primary.pid;
    // Cowork bridge (BigVikBot / Claude cowork group)
    const coworkCfgAbs = path.join(vaultDir, 'vik-tg-bridge-claude.json');
    const coworkPidPath = path.join(vaultDir, 'vik-tg-bridge-claude.pid');
    if (fs.existsSync(coworkCfgAbs)) {
      const coworkEnv = Object.assign({}, process.env, { VIK_BRIDGE_CONFIG: coworkCfgAbs });
      const cowork = _spawn('node', [entry], { detached: false, stdio: 'pipe', env: coworkEnv });
      cowork.stdout.on('data', (d) => console.log('[bridge:cowork]', d.toString().trim()));
      cowork.stderr.on('data', (d) => console.warn('[bridge:cowork:err]', d.toString().trim()));
      cowork.on('exit', (code) => {
        console.log('[bridge:cowork] exited code=' + code);
        try { if (fs.existsSync(coworkPidPath)) { const cur = parseInt(String(fs.readFileSync(coworkPidPath,'utf8')).trim(),10); if (cur === cowork.pid) fs.unlinkSync(coworkPidPath); } } catch (_) {}
      });
      try { fs.writeFileSync(coworkPidPath, String(cowork.pid), 'utf8'); } catch (_) {}
      console.log('[connectors:spawn] bridge:cowork started pid=' + cowork.pid);
    } else {
      console.warn('[connectors:spawn] vik-tg-bridge-claude.json not found — cowork bridge skipped');
    }
    return { ok: true, pid: primary.pid };
  } catch (e) { return { ok: false, reason: e.message }; }
});
ipcMain.handle('connectors:kill', async (_, id) => {
  try {
    // v8.9.75 — kill BOTH primary + cowork bridges via pid-files, not just _connectorPids entry
    const vaultDir = path.join(app.getPath('appData'), 'BigVik', 'vault');
    const killed = [];
    const pidFiles = [
      { file: path.join(vaultDir, 'vik-tg-bridge-primary.pid'), label: 'primary' },
      { file: path.join(vaultDir, 'vik-tg-bridge-claude.pid'),   label: 'cowork'  },
    ];
    for (const { file, label } of pidFiles) {
      try {
        if (!fs.existsSync(file)) continue;
        const pid = parseInt(String(fs.readFileSync(file, 'utf8')).trim(), 10);
        if (pid > 0) { try { process.kill(pid); killed.push({ label, pid }); } catch (_) {} }
        fs.unlinkSync(file);
      } catch (_ePid) {}
    }
    // Also fall back to in-memory PID if no pid-file existed
    const memPid = _connectorPids[id];
    if (memPid && !killed.find(k => k.pid === memPid)) {
      try { process.kill(memPid); killed.push({ label: 'mem', pid: memPid }); } catch (_) {}
    }
    delete _connectorPids[id];
    return { ok: true, killed };
  } catch (e) { return { ok: false, reason: e.message }; }
});
ipcMain.handle('connectors:set_auto_start', async (_, id, on) => {
  try {
    const { runtime } = _loadConnectors();
    runtime.auto_start = runtime.auto_start || {};
    runtime.auto_start[id] = !!on;
    _saveConnectorsRuntime(runtime);
    return { ok: true, id, auto_start: !!on };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('connectors:pid_status', async () => {
  return { ok: true, pids: Object.assign({}, _connectorPids) };
});

// v8.3.83 — Claude Desktop MCP integration. One-click config.
// Reads/writes %APPDATA%/Claude/claude_desktop_config.json, adds the "vik" mcpServer entry.
ipcMain.handle('mcp:claude_status', async () => {
  try {
    const cfgPath = path.join(app.getPath('appData'), 'Claude', 'claude_desktop_config.json');
    if (!fs.existsSync(cfgPath)) return { ok: true, installed: false, reason: 'Claude Desktop config not found — install Claude Desktop first' };
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const hasVik = cfg.mcpServers && cfg.mcpServers.vik;
    return { ok: true, installed: !!hasVik, configPath: cfgPath, entry: hasVik || null };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('mcp:claude_install', async () => {
  try {
    const cfgPath = path.join(app.getPath('appData'), 'Claude', 'claude_desktop_config.json');
    const cfgDir = path.dirname(cfgPath);
    if (!fs.existsSync(cfgDir)) fs.mkdirSync(cfgDir, { recursive: true });
    let cfg = {};
    if (fs.existsSync(cfgPath)) {
      try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (_) { cfg = {}; }
    }
    if (!cfg.mcpServers) cfg.mcpServers = {};
    // Prefer the standalone source; fall back to the embedded copy if the dev folder is gone.
    const standaloneMcp = 'C:\\Users\\Jacob\\Desktop\\social-vik\\mcp\\vik-mcp-server.js';
    const embeddedMcp = path.join(__dirname, 'app', 'plugins', 'social-vik', 'mcp', 'vik-mcp-server.js');
    const serverPath = fs.existsSync(standaloneMcp) ? standaloneMcp : embeddedMcp;
    if (!fs.existsSync(serverPath)) return { ok: false, error: 'vik-mcp-server.js not found at ' + serverPath };
    cfg.mcpServers.vik = { command: 'node', args: [serverPath] };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    return { ok: true, configPath: cfgPath, serverPath, message: 'Installed. Restart Claude Desktop for Vik tools to appear.' };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('mcp:claude_uninstall', async () => {
  try {
    const cfgPath = path.join(app.getPath('appData'), 'Claude', 'claude_desktop_config.json');
    if (!fs.existsSync(cfgPath)) return { ok: true, message: 'Nothing to uninstall' };
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (cfg.mcpServers && cfg.mcpServers.vik) { delete cfg.mcpServers.vik; }
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    return { ok: true, message: 'Removed. Restart Claude Desktop.' };
  } catch (e) { return { ok: false, error: e.message }; }
});

// v8.3.95 — Generate Claude Desktop MCP config entries for ALL enabled vik-mcp-client servers.
// Claude Desktop can then call them directly (parallel to Vik using them). No Vik middle-man.
// v8.3.100 — MCP server profiles — save/load named sets of enabled servers
function _mcpProfilesPath() {
  return path.join(app.getPath('appData'), 'BigVik', 'vault', 'mcp-profiles.json');
}
function _loadMcpProfiles() {
  const p = _mcpProfilesPath();
  if (!fs.existsSync(p)) return {};
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return {}; }
}
function _saveMcpProfiles(obj) {
  const p = _mcpProfilesPath();
  const dir = path.dirname(p);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, 2));
}
ipcMain.handle('mcp:profiles_list', async () => {
  try { return { ok: true, profiles: _loadMcpProfiles() }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('mcp:profiles_save', async (_, name, enabledIds) => {
  try {
    if (!name) return { ok: false, error: 'name required' };
    const profiles = _loadMcpProfiles();
    profiles[name] = { enabled: enabledIds || [], savedAt: Date.now() };
    _saveMcpProfiles(profiles);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('mcp:profiles_delete', async (_, name) => {
  try {
    const profiles = _loadMcpProfiles();
    delete profiles[name];
    _saveMcpProfiles(profiles);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('mcp:claude_propagate_servers', async () => {
  try {
    const cfgPath = path.join(app.getPath('appData'), 'Claude', 'claude_desktop_config.json');
    const regPath = path.join(app.getPath('appData'), 'BigVik', 'vault', 'mcp-servers.json');
    if (!fs.existsSync(regPath)) return { ok: false, error: 'no mcp-servers.json yet — enable at least one server first' };
    const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    const servers = (reg.servers || []).filter((s) => s.enabled && s.command);
    if (!servers.length) return { ok: false, error: 'no enabled MCP servers in registry' };
    let cfg = {};
    if (fs.existsSync(cfgPath)) { try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (_) {} }
    if (!cfg.mcpServers) cfg.mcpServers = {};
    let added = 0;
    for (const s of servers) {
      cfg.mcpServers[s.id] = { command: s.command, args: s.args || [], env: s.env || {} };
      added++;
    }
    if (!fs.existsSync(path.dirname(cfgPath))) fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    return { ok: true, added, configPath: cfgPath, message: added + ' MCP servers now visible in Claude Desktop. Restart Claude.' };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('ollama:probe', async () => {
  return await new Promise((resolve) => {
    try {
      const http = require('http');
      const req = http.get({ host: '127.0.0.1', port: 11434, path: '/api/tags', timeout: 2000 }, (res) => {
        let buf = '';
        res.on('data', (c) => buf += c);
        res.on('end', () => {
          try {
            const j = JSON.parse(buf);
            const models = (j && j.models || []).map((m) => ({ name: m.name, size: m.size, modified: m.modified_at }));
            resolve({ running: true, models, count: models.length });
          } catch (_) { resolve({ running: true, models: [], count: 0, parseError: true }); }
        });
      });
      req.on('error', () => resolve({ running: false, models: [], count: 0 }));
      req.on('timeout', () => { try { req.destroy(); } catch(_){} resolve({ running: false, models: [], count: 0, timeout: true }); });
    } catch (e) { resolve({ running: false, error: e.message }); }
  });
});

// v8.9.36 -- ollama launch toggle
let _ollamaServe = null;
ipcMain.handle('ollama:start', async () => {
  // v8.9.41: detect pre-running system Ollama before spawning our own
  // SIGNED-BY: claude-cowork | DATE: 2026-04-30 | TASK: ollama-toggle-fix
  if (_ollamaServe && !_ollamaServe.killed) return { ok:true, already:true, pid:_ollamaServe.pid };
  // Check if port 11434 is already responding (system tray Ollama)
  const _ollamaRunning = await new Promise(res => {
    const http = require('http');
    const req = http.get('http://127.0.0.1:11434/', r => { r.resume(); res(true); });
    req.on('error', () => res(false));
    req.setTimeout(800, () => { req.destroy(); res(false); });
  });
  if (_ollamaRunning) return { ok:true, already:true, system:true };
  return new Promise((resolve) => {
    try {
      const { spawn } = require('child_process');
      const os = require('os');
      const path = require('path');
      // Resolve ollama exe — check PATH first, then common install locations
      const candidates = [
        'ollama',
        path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe'),
        path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Ollama', 'ollama.exe'),
        'C:\\Program Files\\Ollama\\ollama.exe',
      ];
      const fs = require('fs');
      let exe = candidates.find(c => c === 'ollama' || fs.existsSync(c)) || 'ollama';
      _ollamaServe = spawn(exe, ['serve'], {
        detached: false, stdio: 'ignore', windowsHide: true,
        env: Object.assign({}, process.env),
      });
      _ollamaServe.on('error', (e) => { _ollamaServe=null; resolve({ ok:false, error:e.message }); });
      _ollamaServe.on('exit', () => { _ollamaServe=null; });
      setTimeout(() => resolve({ ok:true, pid:_ollamaServe&&_ollamaServe.pid }), 800);
    } catch(e) { resolve({ ok:false, error:e.message }); }
  });
});
ipcMain.handle('ollama:stop', async () => {
  // v8.9.41: kill BVC-spawned child AND any system ollama.exe process
  // SIGNED-BY: claude-cowork | DATE: 2026-04-30 | TASK: ollama-toggle-fix
  if (_ollamaServe && !_ollamaServe.killed) {
    try { _ollamaServe.kill(); } catch(_) {}
    _ollamaServe = null;
  }
  // Also kill system Ollama (started outside BVC via tray app or autostart)
  try {
    const { execSync } = require('child_process');
    execSync('taskkill /IM ollama.exe /F /T', { stdio: 'ignore' });
  } catch(_) { /* not running or access denied — that is fine */ }
  return { ok: true };
});
app.on('before-quit', () => {
  if (_ollamaServe && !_ollamaServe.killed) { try { _ollamaServe.kill(); } catch(_){} _ollamaServe=null; }
});

ipcMain.handle('scheduler:cancel', async (_, id) => {
  try {
    const dirs = _schedulerDirs();
    const jobFile = path.join(dirs.pending, `job_${id}.json`);
    if (fs.existsSync(jobFile)) fs.unlinkSync(jobFile);
    const taskName = `BigVik_${id}`;
    return await new Promise((resolve) => {
      _schedExecFile('schtasks.exe', ['/Delete', '/TN', taskName, '/F'], (err, stdout, stderr) => {
        // Non-zero exit if task doesn't exist — that's fine, we still removed the file
        resolve({ ok: true, removed: jobFile, schtasksOutput: stderr || stdout || '' });
      });
    });
  } catch (e) { return { ok: false, reason: e.message }; }
});

// ── Social Vik — mini-agent plugin bridge ─────────────────────
// [PROTECTED v8.1.1 — brand-aware cred lookup] see FEATURES.md §5 · Brand Cards
// getCreds resolves the currently-active brand card and returns THAT brand's
// per-platform creds (e.g. %APPDATA%/BigVik/vault/vik-tim/brands/vtsd/twitter.json).
// Falls back to the legacy flat vault only if no active brand is set.
try {
  // [PROTECTED v8.1.5 — asar-safe absolute path]
  const bridgePath = path.join(__dirname, 'app', 'plugins', 'social-vik', 'agent', 'claw-bridge.js');
  const svBridge = require(bridgePath);
  const svResult = svBridge.register(ipcMain, {
    getCreds: (platform) => {
      // v8.3.51 — alias normalization: 'x' / 'twitter/x' / 'tw' -> 'twitter'
      // Previously caused "missing Twitter API keys" because getCreds('x') looked for vtsd/x.json.
      const aliasMap = { 'x': 'twitter', 'X': 'twitter', 'twitter/x': 'twitter', 'tw': 'twitter' };
      const p = aliasMap[platform] || aliasMap[String(platform||'').toLowerCase()] || platform;
      try {
        const brandsDirRuntime = path.join(VAULT_DIR, 'vik-tim', 'brands');
        const activeFile = path.join(brandsDirRuntime, '_active.txt');
        if (fs.existsSync(activeFile)) {
          const activeBrand = fs.readFileSync(activeFile, 'utf8').trim();
          if (activeBrand) {
            const credFile = path.join(brandsDirRuntime, activeBrand, p + '.json');
            if (fs.existsSync(credFile)) {
              return JSON.parse(fs.readFileSync(credFile, 'utf8'));
            }
          }
        }
      } catch (e) { console.warn('[SocialVik] Brand cred lookup error:', e.message); }
      // Legacy fallback: flat vault
      const all = vaultRead();
      return all[p] || null;
    }
  });
  console.log('[SocialVik] Registered', svResult.registeredHandlers.length, 'IPC handlers');
} catch (e) {
  console.warn('[SocialVik] Plugin not available:', e.message);
}

// v8.3.89 — vik-mcp-client plugin load. Standalone plugin at app/plugins/vik-mcp-client/.
// If absent, this block silently no-ops — the app runs fine without it.
try {
  const mcpcEntry = path.join(__dirname, 'app', 'plugins', 'vik-mcp-client', 'agent', 'index.js');
  if (fs.existsSync(mcpcEntry)) {
    const mcpc = require(mcpcEntry);
    const result = mcpc.register(ipcMain, {
      appDataDir: app.getPath('appData'),
      log: (level, msg) => console.log('[mcp-client:' + level + ']', msg)
    });
    console.log('[mcp-client] plugin registered —', result.registeredHandlers.length, 'IPC handlers');
  }
} catch (e) {
  console.warn('[mcp-client] plugin load failed:', e.message);
}

// v8.3.106 — oauth-tools: OAuth-backed tool executors (gmail, sheets, calendar, drive, slack, spotify).
// Reads tokens from vault, calls provider APIs, silent refresh on expiry. Bridges as window.vikTools.
try {
  const otEntry = path.join(__dirname, 'app', 'plugins', 'oauth-tools.js');
  if (fs.existsSync(otEntry)) {
    const ot = require(otEntry);
    const result = ot.register(ipcMain, {
      log: (level, msg) => console.log('[oauth-tools:' + level + ']', msg)
    });
    console.log('[oauth-tools] registered —', result.tools.length, 'tools:', result.tools.join(', '));
  }
} catch (e) {
  console.warn('[oauth-tools] load failed:', e.message);
}

// v8.9.0 — SIMLINK plugin load. Standalone source at C:\\Users\\Jacob\\Desktop\\simlink,
// mirrored into app/plugins/simlink by sync-plugins.js. Declares extra /bridge/ask
// tools (gmail/sheets/calendar/drive/slack/spotify/stats_query) and MVC-facing
// snap-buddy / copilot IPC. All executors reuse existing oauth-tools + buddy IPC —
// this plugin is glue, not logic.
try {
  const simlinkEntry = path.join(__dirname, 'app', 'plugins', 'simlink', 'agent', 'index.js');
  if (fs.existsSync(simlinkEntry)) {
    const simlink = require(simlinkEntry);
    const result = simlink.register(ipcMain, {
      log: (level, msg) => console.log('[simlink:' + level + ']', msg),
      bridgeExecute: _bridgeExecuteTool
    });
    // Merge plugin-declared bridge tools + executors into the global registries
    // that _filterBridgeTools / _bridgeExecuteTool read. Safe to call multiple
    // times during dev-reload — the concat + de-dupe in _filterBridgeTools handles it.
    if (typeof simlink.getBridgeTools === 'function') {
      const extra = simlink.getBridgeTools() || [];
      _bridgePluginTools = _bridgePluginTools.concat(extra);
    }
    if (typeof simlink.getBridgeExecutors === 'function') {
      const execMap = simlink.getBridgeExecutors() || {};
      Object.assign(_bridgePluginExecutors, execMap);
    }
    console.log('[simlink] plugin registered —', result.registeredHandlers.length, 'IPC handlers,', result.declaredBridgeTools.length, 'bridge tools merged:', result.declaredBridgeTools.join(', '));
  }
} catch (e) {
  console.warn('[simlink] plugin load failed:', e.message);
}

// v8.3.107 — app2app: bidirectional agent-to-agent toggle. exposeMcp + useClaudeApi flags persisted
// in vault. Gates /bridge/tool & /bridge/tools endpoints based on exposeMcp. Bridges as window.vikApp2App.
let _app2AppMod = null;
try {
  const a2aEntry = path.join(__dirname, 'app', 'plugins', 'app2app.js');
  if (fs.existsSync(a2aEntry)) {
    _app2AppMod = require(a2aEntry);
    _app2AppMod.register(ipcMain, {
      log: (level, msg) => console.log('[app2app:' + level + ']', msg)
    });
  }
} catch (e) {
  console.warn('[app2app] load failed:', e.message);
}
function _isMcpExposed() {
  try { return _app2AppMod ? _app2AppMod.isMcpExposed() : true; } catch (_) { return true; }
}


// v8.5.0 / v8.6.5 — shared handle to trade-executor, populated by wallet.register's
// onTradeReady callback. wallet-lift consumes this via opts.trade.
let _tradeExecutor = null;

// v8.3.138 — wallet plugin (scaffold only in v1; inert IPC handlers return not-ready).
let _walletMod = null;
try {
  const walEntry = path.join(__dirname, 'app', 'plugins', 'wallet', 'index.js');
  if (fs.existsSync(walEntry)) {
    _walletMod = require(walEntry);
    _walletMod.register(ipcMain, {
      vaultDir: VAULT_DIR,
      onTradeReady: (trade) => { _tradeExecutor = trade; }
    });
    console.log('[wallet] plugin scaffold registered');
  }
} catch (e) { console.warn('[wallet] scaffold load failed:', e.message); }

// v8.3.150 — buddy-dock plugin: Electron BrowserViews pinned next to BVC, Vik drives them.
let _buddyMod = null;
try {
  const bdEntry = path.join(__dirname, 'app', 'plugins', 'buddy-dock.js');
  if (fs.existsSync(bdEntry)) {
    _buddyMod = require(bdEntry);
    _buddyMod.register(ipcMain, {
      getMainWindow: () => mainWindow
    });
  }
} catch (e) { console.warn('[buddy-dock] load failed:', e.message); }

// v8.4.0 / v8.6.5 — register vik-bus IPC handlers. Module was loaded early
// (see `let _busMod` block near top of file) so wrapIpcMain could run first;
// this call wires the actual bus:* IPC channels.
try {
  if (_busMod && typeof _busMod.register === 'function') {
    _busMod.register(ipcMain, { vaultDir: VAULT_DIR });
  }
} catch (e) { console.warn('[vik-bus] register failed:', e && e.message); }

// v8.9.17 -- vik-model-router: per-backend health + fallback chain.
let _modelRouterMod = null;
try {
  const _mrEntry = path.join(__dirname, 'app', 'plugins', 'vik-model-router', 'index.js');
  if (fs.existsSync(_mrEntry) && _busMod) {
    _modelRouterMod = require(_mrEntry);
    _modelRouterMod.init({ bus: _busMod, logger: console });
  }
} catch (e) { console.warn('[vik-model-router] load/init failed:', e && e.message); }

// v8.9.14 -- vik-intent: regex router subscribing to bridge.message.route bus hook.
let _intentMod = null;
let _latticeCtxMod = null;
let _latticeMindMod = null;
let _currentLatticeCtx = '';
try {
  const _intentEntry = path.join(__dirname, 'app', 'plugins', 'vik-intent', 'index.js');
  if (fs.existsSync(_intentEntry) && _busMod) {
    _intentMod = require(_intentEntry);
    _intentMod.init({ bus: _busMod, vaultDir: VAULT_DIR, logger: console });
  }
} catch (e) { console.warn('[vik-intent] load/init failed:', e && e.message); }

// lattice-context: semantic frame injector
try {
  const _lcEntry = path.join(__dirname, 'app', 'plugins', 'lattice-context', 'index.js');
  if (fs.existsSync(_lcEntry)) {
    _latticeCtxMod = require(_lcEntry);
    if (typeof _latticeCtxMod.buildContext !== 'function') _latticeCtxMod = null;
    else if (_busMod) _latticeCtxMod.init({ bus: _busMod, logger: console });
  }
} catch (e) { console.warn('[lattice-context] load failed:', e && e.message); }
// lattice-mind: native lattice brain + vik-substrata voice (priority 20)
// Supersedes lattice-context (priority 5). Hooks bridge.message.route via bus.
try {
  const _lmEntry = path.join(__dirname, 'app', 'plugins', 'lattice-mind', 'index.js');
  if (fs.existsSync(_lmEntry)) {
    _latticeMindMod = require(_lmEntry);
    if (_busMod && typeof _latticeMindMod.init === 'function') {
      _latticeMindMod.init({ bus: _busMod, logger: console });
    }
  }
} catch (e) { console.warn('[lattice-mind] load/init failed:', e && e.message); }

// v8.9.21 (restore of v8.9.4) -- intel-publisher: publishes intel.* bus events
// consumed by VikTDer v0.30.0+ via /bus/events SSE. Standalone BVC: fan-out to zero.
let _intelPubMod = null;
try {
  const _intelEntry = path.join(__dirname, 'app', 'plugins', 'intel-publisher', 'index.js');
  if (fs.existsSync(_intelEntry) && _busMod) {
    _intelPubMod = require(_intelEntry);
    _intelPubMod.init({ bus: _busMod, logger: console });
    _intelPubMod._inited = true;
  }
} catch (e) { console.warn('[intel-publisher] load/init failed:', e && e.message); }

// v8.9.11 — vik-budget: daily token/call ceiling per LLM backend.
let _budgetMod = null;
try {
  const _budgetEntry = path.join(__dirname, 'app', 'plugins', 'vik-budget', 'index.js');
  if (fs.existsSync(_budgetEntry)) {
    _budgetMod = require(_budgetEntry);
    _budgetMod.init({ vaultDir: VAULT_DIR, logger: console });
  }
} catch (e) { console.warn('[vik-budget] load/init failed:', e && e.message); }

// v8.4.0 / v8.6.5 — vik-lift (durable workflow engine) — define/start/status/cancel IPC.
let _liftMod = null;
try {
  const _liftEntry = path.join(__dirname, 'app', 'plugins', 'vik-lift.js');
  if (fs.existsSync(_liftEntry)) {
    _liftMod = require(_liftEntry);
    _liftMod.register(ipcMain, { bus: _busMod, vaultDir: VAULT_DIR });
  }
} catch (e) { console.warn('[vik-lift] load/register failed:', e && e.message); }

// v8.5.0 / v8.6.5 — wallet-lift: registers the `wallet.trade` lift definition
// against vik-lift, wiring it to the trade-executor (captured via wallet's
// onTradeReady callback above). Must run AFTER wallet register and AFTER vik-lift.
try {
  const _walletLiftEntry = path.join(__dirname, 'app', 'plugins', 'wallet', 'wallet-lift.js');
  if (fs.existsSync(_walletLiftEntry) && _liftMod && _tradeExecutor) {
    const _walletLiftMod = require(_walletLiftEntry);
    _walletLiftMod.register(ipcMain, {
      lift: _liftMod,
      bus: _busMod,
      trade: _tradeExecutor
    });
  } else if (!_tradeExecutor) {
    console.warn('[wallet-lift] trade-executor not ready; skipping (wallet may have failed to load)');
  }
} catch (e) { console.warn('[wallet-lift] load/register failed:', e && e.message); }

// v8.4.0 / v8.6.5 — lift-demo: tiny demo workflow so Jacob can smoke-test vikLift.
try {
  const _liftDemoEntry = path.join(__dirname, 'app', 'plugins', 'lift-demo.js');
  if (fs.existsSync(_liftDemoEntry) && _liftMod) {
    const _liftDemoMod = require(_liftDemoEntry);
    _liftDemoMod.register(ipcMain, { lift: _liftMod, bus: _busMod });
  }
} catch (e) { console.warn('[lift-demo] load/register failed:', e && e.message); }

// v8.5.0 / v8.6.5 — local-buddy: snap native OS windows next to BVC + drive them
// via UI Automation / mouse events. Companion to buddy-dock (which is in-app).
try {
  const _lbEntry = path.join(__dirname, 'app', 'plugins', 'local-buddy.js');
  if (fs.existsSync(_lbEntry)) {
    const _lbMod = require(_lbEntry);
    _lbMod.register(ipcMain, { vaultDir: VAULT_DIR, getMainWindow: () => mainWindow }); // v8.9.40: wire getMainWindow so snap() can move + AOT BVC window
  }
} catch (e) { console.warn('[local-buddy] load/register failed:', e && e.message); }


// v8.3.135 — setup wizard plugin: first-run onboarding flow.
let _setupMod = null;
try {
  const swEntry = path.join(__dirname, 'app', 'plugins', 'setup-wizard.js');
  if (fs.existsSync(swEntry)) {
    _setupMod = require(swEntry);
    _setupMod.register(ipcMain, { vaultDir: VAULT_DIR });
    console.log('[setup-wizard] plugin registered — 4 IPC handlers');
  }
} catch (e) { console.warn('[setup-wizard] load failed:', e.message); }

// v8.3.132 — tunnel plugin: Cloudflare Tunnel for remote MVC access (out-of-house).
// Must load BEFORE pair-qr so pair-qr can pull getTunnelUrl from it.
let _tunnelMod = null;
try {
  const tnEntry = path.join(__dirname, 'app', 'plugins', 'tunnel.js');
  if (fs.existsSync(tnEntry)) {
    _tunnelMod = require(tnEntry);
    _tunnelMod.register(ipcMain, {
      port: 8477,
      vaultDir: VAULT_DIR,
      log: (level, msg) => console.log('[tunnel:' + level + ']', msg)
    });
    console.log('[tunnel] plugin registered — 3 IPC handlers');
  }
} catch (e) { console.warn('[tunnel] load failed:', e.message); }

// v8.3.128 — pair-qr plugin: BVC generates QR code for MVC (Mobile Vik Claw) to scan.
// v8.3.132 — pair-qr now asks tunnel for the active public URL, falls back to LAN IP.
try {
  const pqEntry = path.join(__dirname, 'app', 'plugins', 'pair-qr.js');
  if (fs.existsSync(pqEntry)) {
    const _pqMod = require(pqEntry);
    _pqMod.register(ipcMain, {
      getApp2AppToken: () => { try { return _app2AppMod ? _app2AppMod.bridgeToken() : ''; } catch(_){ return ''; } },
      getApp2AppLabel: () => { try { return require('os').hostname(); } catch(_){ return 'my pc'; } },
      getTunnelUrl: () => { try { return _tunnelMod ? _tunnelMod.getActiveUrl() : null; } catch(_){ return null; } }
    });
    console.log('[pair-qr] plugin registered — 2 IPC handlers');
  }
} catch (e) { console.warn('[pair-qr] load failed:', e.message); }
// v8.3.114 — bridge auth. If bridgeToken is set, /bridge/* endpoints require
// the X-Vik-Token header to match. Empty token = no check (LAN-safe default).
function _bridgeAuthCheck(req) {
  try {
    const expected = _app2AppMod ? _app2AppMod.bridgeToken() : '';
    if (!expected) return { ok: true }; // no token configured, no check
    const hdr = req.headers['x-vik-token'] || req.headers['X-Vik-Token'] || '';
    if (hdr === expected) return { ok: true };
    return { ok: false, error: 'bridge: auth token missing or incorrect' };
  } catch (_) { return { ok: true }; } // fail-open if module unavailable
}

// Brand Cards — Viki's bundled toolkit.
// [PROTECTED v8.3.0 — brand cards owned by social-vik plugin; if Viki disabled, no brand cards]
// Storage path retained for backward compat: %APPDATA%/BigVik/vault/vik-tim/brands/
const BRANDS_DIR = path.join(app.getPath('appData'), 'BigVik', 'vault', 'vik-tim', 'brands');
try {
  const bcModulePath = path.join(__dirname, 'app', 'plugins', 'social-vik', 'agent', 'brand-cards.js');
  if (fs.existsSync(bcModulePath)) {
    const bcModule = require(bcModulePath);
    bcModule.register(ipcMain, { fs, path, brandsDir: BRANDS_DIR });
    console.log('[BrandCards] Loaded from Viki plugin');
  } else {
    console.log('[BrandCards] Viki plugin not present — brand cards disabled');
  }
}
 catch (e) {
  console.warn('[BrandCards] Failed to load from Viki plugin:', e.message);
}

// v8.9.45 — warroom-bridge plugin — SIGNED-BY: claude-cowork | DATE: 2026-05-01
try {
  const _wrbEntry = path.join(__dirname, 'app', 'plugins', 'warroom-bridge', 'agent', 'index.js');
  if (fs.existsSync(_wrbEntry)) {
    const _wrbMod = require(_wrbEntry);
    if (typeof _wrbMod.register === 'function') {
      _wrbMod.register(ipcMain, {
        log: (level, msg) => console.log('[warroom-bridge:' + level + ']', msg)
      });
      console.log('[WarroomBridge] Loaded — warroom-push, nb-post, agent-status live');
    }
  } else { console.log('[WarroomBridge] Plugin not present — skipped'); }
} catch (_wrbErr) { console.warn('[WarroomBridge] Load failed:', _wrbErr.message); }

// v8.9.126 - bvc-stt-cloud plugin (speech-to-text via OpenAI Whisper). SIGNED-BY: fzznt-c3rpe
// Wires the plugin's register(ipcMain) into main so stt:transcribe IPC becomes available.
// Renderer bridge window.bvcSttCloud is exposed in preload.js (separate block).
// Pattern: BVC BUILD MAP §5.8 + §5.5 (corrected: every plugin is hand-wired, no auto-expose).
try {
  const _sttEntry = path.join(__dirname, 'app', 'plugins', 'bvc-stt-cloud', 'agent', 'index.js');
  if (fs.existsSync(_sttEntry)) {
    const _sttMod = require(_sttEntry);
    if (typeof _sttMod.register === 'function') {
      _sttMod.register(ipcMain, { appDataDir: app.getPath('appData') });
      console.log('[stt-cloud] plugin registered - stt:transcribe live');
    }
  } else { console.log('[stt-cloud] Plugin not present at', _sttEntry, '- skipped'); }
} catch (_sttErr) { console.warn('[stt-cloud] Load failed:', _sttErr && _sttErr.message); }

// v8.9.129 - bvc-stt-local plugin (offline Whisper.cpp). SIGNED-BY: fzznt-cowork-20260522T1154-9b4d7e6
// Spawns whisper.exe with bundled ggml-tiny.en.bin. No key, no internet.
try {
  const _sttLocalEntry = path.join(__dirname, 'app', 'plugins', 'bvc-stt-local', 'agent', 'index.js');
  if (fs.existsSync(_sttLocalEntry)) {
    const _sttLocalMod = require(_sttLocalEntry);
    if (typeof _sttLocalMod.register === 'function') {
      _sttLocalMod.register(ipcMain, { appDataDir: app.getPath('appData') });
      console.log('[stt-local] plugin registered - stt-local:transcribe live');
    }
  } else { console.log('[stt-local] Plugin not present at', _sttLocalEntry, '- skipped'); }
} catch (_sttLocalErr) { console.warn('[stt-local] Load failed:', _sttLocalErr && _sttLocalErr.message); }

// v0.2.0 - bvc-cascade-tool plugin (Cascade rig tools: recall/search/rules/build/status). SIGNED-BY: fzznt-cascade-wire-20260726
// Wires register(ipcMain) so cascade:* IPC becomes available; colon channels auto-tee to vik-bus.
// Renderer bridge window.bvcCascadeTool is exposed in preload.js (separate block). Pattern: BUILD MAP 5.5/5.8.
try {
  const _cascEntry = path.join(__dirname, 'app', 'plugins', 'bvc-cascade-tool', 'agent', 'index.js');
  if (fs.existsSync(_cascEntry)) {
    const _cascMod = require(_cascEntry);
    if (typeof _cascMod.register === 'function') {
      _cascMod.register(ipcMain, { appDataDir: app.getPath('appData') });
      if (typeof _cascMod.getBridgeExecutors === 'function') {
        Object.assign(_bridgePluginExecutors, _cascMod.getBridgeExecutors() || {});
      }
      console.log('[bvc-cascade-tool] plugin registered - cascade:* live (renderer + bridge)');
    }
  } else { console.log('[bvc-cascade-tool] Plugin not present at', _cascEntry, '- skipped'); }
} catch (_cascErr) { console.warn('[bvc-cascade-tool] Load failed:', _cascErr && _cascErr.message); }

// v8.9.64 — cockpit-launcher main-process plugin — SIGNED-BY: fzznt-cowork-20260509T0522-e9a09e1
// Standalone Electron BrowserWindow: token manager (VAULT/ROTATOR/SHRED), NB mgmt, bat launcher.
// Registers cockpit:toggle / cockpit:exec / cockpit:status via internal _wireIpc().
// cockpit:launch wired here (not in plugin _wireIpc) so it's available to preload bridge.
try {
  const _cockpitEntry = path.join(__dirname, 'app', 'plugins', 'cockpit-launcher', 'index.js');
  if (fs.existsSync(_cockpitEntry)) {
    const _cockpitMod = require(_cockpitEntry);
    _cockpitMod.register({
      log: (level, msg) => console.log('[cockpit:' + level + ']', msg)
    });
    ipcMain.handle('cockpit:launch', async () => _cockpitMod.launch());
    console.log('[Cockpit] Loaded v2.3.0 — launch / toggle / exec / status live');
  } else {
    console.log('[Cockpit] Plugin not present at', _cockpitEntry, '— skipped');
  }
} catch (_ckErr) { console.warn('[Cockpit] Load failed:', _ckErr && _ckErr.message); }

// v8.9.64+ - VIKZBITZ Chip System - plugin-loaded
// SIGNED-BY: fzznt-ca7b62c-bvc-plugin-arch | DATE: 2026-06-06
try {
  const _vzEntry = path.join(__dirname, 'app', 'plugins', 'vikzbitz', 'agent', 'index.js');
  if (fs.existsSync(_vzEntry)) {
    const _vzMod = require(_vzEntry);
    if (typeof _vzMod.register === 'function') {
      _vzMod.register(ipcMain, { app: app, log: (msg) => console.log('[vikzbitz]', msg) });
      console.log('[VIKZBITZ] Chip system live - list / registry-fetch / install / toggle / eject / open');
    }
  } else { console.log('[VIKZBITZ] Plugin not present - skipped'); }
} catch (_vzErr) { console.warn('[VIKZBITZ] Load failed:', _vzErr && _vzErr.message); }


// v8.9.64+ - panel-jack plugin - panel management host
// SIGNED-BY: fzznt-ca7b62c-bvc-plugin-arch | DATE: 2026-06-06
try {
  const _pjEntry = path.join(__dirname, 'app', 'plugins', 'panel-jack', 'agent', 'index.js');
  if (fs.existsSync(_pjEntry)) {
    const _pjMod = require(_pjEntry);
    if (typeof _pjMod.register === 'function') {
      _pjMod.register(ipcMain, { log: (msg) => console.log('[panel-jack]', msg) });
      console.log('[panel-jack] panel management host live');
    }
  } else { console.log('[panel-jack] Plugin not present - skipped'); }
} catch (_pjErr) { console.warn('[panel-jack] Load failed:', _pjErr && _pjErr.message); }

// v0.1.0 - comms-core plugin - FizzNetwork transport host
// SIGNED-BY: fzznt-ca7b62c-bvc-plugin-arch | DATE: 2026-06-06
try {
  const _ccEntry = path.join(__dirname, 'app', 'plugins', 'comms-core', 'agent', 'index.js');
  if (fs.existsSync(_ccEntry)) {
    const _ccMod = require(_ccEntry);
    if (typeof _ccMod.register === 'function') {
      _ccMod.register(ipcMain, { log: (msg) => console.log('[comms-core]', msg) });
      console.log('[comms-core] transport host live');
    }
  } else { console.log('[comms-core] Plugin not present - skipped'); }
} catch (_ccErr) { console.warn('[comms-core] Load failed:', _ccErr && _ccErr.message); }

// v1.0.0 - nav plugin - navigation host
// SIGNED-BY: fzznt-ca7b62c-bvc-plugin-arch | DATE: 2026-06-06
try {
  const _navEntry = path.join(__dirname, 'app', 'plugins', 'nav', 'agent', 'index.js');
  if (fs.existsSync(_navEntry)) {
    const _navMod = require(_navEntry);
    if (typeof _navMod.register === 'function') {
      _navMod.register(ipcMain, { log: (msg) => console.log('[nav]', msg) });
      console.log('[nav] navigation host live');
    }
  } else { console.log('[nav] Plugin not present - skipped'); }
} catch (_navErr) { console.warn('[nav] Load failed:', _navErr && _navErr.message); }

// ── Web Search & URL Fetch (bypass CORS) ─────────────────────
const https = require('https');
const urlMod = require('url');


// cfm:connect -- BVC machine credential -> auth.fizznet.xyz -> CFM stream creds
// Reads vault/keys.json bv_cfm_creds, gets RS256 machine token, calls CFM bvc-connect.
ipcMain.handle('cfm:connect', async function() {
  try {
    const path = require('path');
    const fs   = require('fs');
    const { app } = require('electron');
    const vaultPath = path.join(app.getPath('appData'), 'BigVik', 'vault', 'keys.json');

    let creds;
    try {
      const vault = JSON.parse(fs.readFileSync(vaultPath, 'utf8'));
      creds = vault.bv_cfm_creds;
      if (!creds) throw new Error('bv_cfm_creds key missing');
    } catch (e) {
      return { ok: false, error: 'vault/keys.json missing bv_cfm_creds -- run BVC setup.' };
    }

    if (!creds.client_id || !creds.client_secret || !creds.auth_url || !creds.cfm_url) {
      return { ok: false, error: 'bv_cfm_creds missing required fields: client_id, client_secret, auth_url, cfm_url' };
    }

    // Step 1: exchange machine credentials for RS256 JWT at auth.fizznet.xyz
    const tokenRes = await fetch(creds.auth_url, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ client_id: creds.client_id, client_secret: creds.client_secret })
    });
    if (!tokenRes.ok) {
      const e = await tokenRes.json().catch(() => ({}));
      return { ok: false, error: 'Auth gateway error: ' + (e.error || tokenRes.status) };
    }
    const { accessToken } = await tokenRes.json();

    // Step 2: call CFM /api/cfm-bvc-connect with machine JWT
    const cfmRes = await fetch(creds.cfm_url, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + accessToken }
    });
    const data = await cfmRes.json().catch(() => ({}));
    if (!cfmRes.ok || !data.ok) {
      return { ok: false, error: 'CFM error: ' + (data.error || cfmRes.status) };
    }

    return { ok: true, rtmp_url: data.rtmp_url, hls_url: data.hls_url,
             session_id: data.session_id, slot_end: data.slot_end, auth_method: data.auth_method };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});
// cfm:status -- return current CFM session state (stateless v1)
ipcMain.handle('cfm:status', async function() {
  return { ok: true, connected: false };
});

// cfm:end-session -- close DB session + drop RTMP publisher
// v8.3.126 -- SIGNED-BY: fzznt-ca7b62c5-cfm-end-session | DATE: 2026-06-07
ipcMain.handle('cfm:end-session', async function() {
  try {
    const _path = require('path');
    const _fs   = require('fs');
    const { app: _app } = require('electron');
    const _vaultPath = _path.join(_app.getPath('appData'), 'BigVik', 'vault', 'keys.json');
    let _creds;
    try {
      const _vault = JSON.parse(_fs.readFileSync(_vaultPath, 'utf8'));
      _creds = _vault.bv_cfm_creds;
      if (!_creds) throw new Error('bv_cfm_creds key missing');
    } catch (_e) {
      return { ok: false, error: 'vault/keys.json missing bv_cfm_creds' };
    }
    if (!_creds.client_id || !_creds.client_secret || !_creds.auth_url || !_creds.cfm_url) {
      return { ok: false, error: 'bv_cfm_creds missing required fields' };
    }
    // Derive end-session URL from cfm_url (same origin, different path)
    const _endUrl = (function() {
      try { return new URL(_creds.cfm_url).origin + '/api/cfm-end-session'; }
      catch (_) { return _creds.cfm_url.replace(/\/api\/cfm-bvc-connect.*$/, '/api/cfm-end-session'); }
    })();
    // Get machine token
    const _tokenRes = await fetch(_creds.auth_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: _creds.client_id, client_secret: _creds.client_secret })
    });
    if (!_tokenRes.ok) {
      const _te = await _tokenRes.json().catch(() => ({}));
      return { ok: false, error: 'Auth gateway error: ' + (_te.error || _tokenRes.status) };
    }
    const { accessToken: _tok } = await _tokenRes.json();
    // Call /api/cfm-end-session
    const _endRes = await fetch(_endUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _tok }
    });
    const _data = await _endRes.json().catch(() => ({}));
    return { ok: _data.ok !== false, db_ended: _data.db_ended, rtmp_dropped: _data.rtmp_dropped, errors: _data.errors };
  } catch (_e) {
    return { ok: false, error: _e.message };
  }
});

// cfm:dj-login -- open CFM DJ login dashboard in a child window
// After login, sends cfm:dj-logged-in back to the renderer with email.
// Phase 4: pass dj_token alongside machine token in cfm:connect for slot auth.
ipcMain.handle('cfm:dj-login', async function(event) {
  try {
    const { BrowserWindow } = require('electron');
    const loginUrl = 'https://clarendon-fm-on-oum.vercel.app/dj/login?redirect=bvc';
    const win = new BrowserWindow({
      width: 480, height: 660,
      title: 'Clarendon FM - DJ Login',
      autoHideMenuBar: true,
      webPreferences: { nodeIntegration: false, contextIsolation: true }
    });
    win.loadURL(loginUrl);
    win.webContents.on('did-navigate', function(ev, url) {
      // Detect successful login by redirect URL pattern
      if (url.includes('/dj/dashboard') || url.includes('bvc=logged-in')) {
        win.webContents.executeJavaScript(
          'document.querySelector("meta[name=cfm-email]")?.content || ' +
          'document.querySelector(".dj-email")?.textContent || ""'
        ).then(function(email) {
          if (event.sender && !event.sender.isDestroyed()) {
            event.sender.send('cfm:dj-logged-in', { email: email || '' });
          }
          setTimeout(function() { if (!win.isDestroyed()) win.close(); }, 800);
        }).catch(function() {
          if (!win.isDestroyed()) win.close();
        });
      }
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
});

function nodeFetch(targetUrl, opts = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const mod = parsed.protocol === 'https:' ? https : http;
    const reqOpts = {
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: opts.method || 'GET',
      headers: {
        'User-Agent': 'BigVikClaw/1.0',
        ...(opts.headers || {})
      },
      timeout: 15000
    };
    const req = mod.request(reqOpts, res => {
      // Follow redirects (up to 3)
      if ([301,302,307,308].includes(res.statusCode) && res.headers.location) {
        if ((opts._redirects || 0) >= 3) { reject(new Error('Too many redirects')); return; }
        nodeFetch(res.headers.location, { ...opts, _redirects: (opts._redirects||0)+1 }).then(resolve).catch(reject);
        res.resume();
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out')); });
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

ipcMain.handle('web:search', async (_, query) => {
  try {
    const encoded = encodeURIComponent(query);
    const url = `https://html.duckduckgo.com/html/?q=${encoded}`;
    const result = await nodeFetch(url);
    // Extract search result snippets from DDG HTML
    const results = [];
    const regex = /<a[^>]+class="result__a"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = regex.exec(result.body)) !== null && results.length < 8) {
      const href = decodeURIComponent((match[1].match(/uddg=([^&]*)/) || [])[1] || match[1]);
      const title = match[2].replace(/<[^>]+>/g, '').trim();
      const snippet = match[3].replace(/<[^>]+>/g, '').trim();
      if (title && href) results.push({ title, url: href, snippet });
    }
    return { ok: true, results };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('web:fetch', async (_, url) => {
  try {
    const result = await nodeFetch(url);
    return { ok: true, status: result.status, body: result.body };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// ── File System IPC handlers ─────────────────────────────────
ipcMain.handle('fs:readFile', async (_, filePath) => {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return { ok: true, content };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('fs:writeFile', async (_, filePath, content) => {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
    return { ok: true, path: filePath, bytes: Buffer.byteLength(content, 'utf8') };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// v8.3.40 — fs:find — recursive filename search. v8.3.41 — interruptible + time budget.
ipcMain.handle('fs:find', async (_, opts) => {
  try {
    const dir = String((opts && opts.path) || '');
    const namePattern = String((opts && opts.pattern) || '');
    if (!dir || !namePattern) return { ok: false, error: 'path + pattern required' };
    if (!fs.existsSync(dir)) return { ok: false, error: 'path does not exist: ' + dir };
    const flags = (opts && opts.caseSensitive) ? '' : 'i';
    let re;
    try { re = new RegExp(namePattern, flags); }
    catch (_) { re = new RegExp(namePattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags); }
    const maxResults = Math.min(500, (opts && opts.maxResults) || 100);
    const timeBudgetMs = Math.min(30000, (opts && opts.timeBudgetMs) || 8000);
    const maxDepth = Math.min(10, (opts && opts.maxDepth) || 6);
    const deadline = Date.now() + timeBudgetMs;
    const skipDirs = new Set(['node_modules', '.git', 'dist', '_iterations', 'versions', '.next', 'build', 'audits', 'AppData', '$Recycle.Bin', 'Windows', 'Program Files', 'Program Files (x86)', 'ProgramData', 'System Volume Information']);
    const results = [];
    let dirsScanned = 0;
    let timedOut = false;

    async function walk(current, depth) {
      if (results.length >= maxResults) return;
      if (depth > maxDepth) return;
      if (Date.now() > deadline) { timedOut = true; return; }
      // Yield to event loop every 25 dirs so the main process stays responsive
      if (++dirsScanned % 25 === 0) await new Promise(r => setImmediate(r));

      let entries;
      try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch (_) { return; }
      for (const entry of entries) {
        if (results.length >= maxResults) return;
        if (Date.now() > deadline) { timedOut = true; return; }
        if (entry.isDirectory()) {
          if (skipDirs.has(entry.name)) continue;
          if (entry.name.startsWith('.')) continue;
          await walk(path.join(current, entry.name), depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        if (re.test(entry.name)) {
          const full = path.join(current, entry.name);
          let size = null;
          try { size = fs.statSync(full).size; } catch (_) {}
          results.push({ path: full, name: entry.name, size });
        }
      }
    }
    await walk(dir, 0);
    return { ok: true, results, dirsScanned, truncated: results.length >= maxResults, timedOut };
  } catch (e) { return { ok: false, error: e.message }; }
});

// v8.3.39 — fs:search — recursive content search. v8.3.41 — interruptible + time budget.
ipcMain.handle('fs:search', async (_, opts) => {
  try {
    const dir = String((opts && opts.path) || '');
    const patternStr = String((opts && opts.pattern) || '');
    if (!dir || !patternStr) return { ok: false, error: 'path + pattern required' };
    if (!fs.existsSync(dir)) return { ok: false, error: 'path does not exist: ' + dir };

    const flags = (opts && opts.caseSensitive) ? '' : 'i';
    let re;
    try { re = new RegExp(patternStr, flags); }
    catch (e) { re = new RegExp(patternStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags); }

    const extFilter = (opts && opts.extensions) || null;
    const maxMatches = Math.min(500, (opts && opts.maxMatches) || 100);
    const maxFileBytes = 1024 * 1024;
    const timeBudgetMs = Math.min(30000, (opts && opts.timeBudgetMs) || 8000);
    const maxDepth = Math.min(10, (opts && opts.maxDepth) || 6);
    const deadline = Date.now() + timeBudgetMs;
    const skipDirs = new Set(['node_modules', '.git', 'dist', '_iterations', 'versions', '.next', 'build', 'audits', 'AppData', '$Recycle.Bin', 'Windows', 'Program Files', 'Program Files (x86)', 'ProgramData', 'System Volume Information']);
    const skipExt = new Set(['.exe','.dll','.pdb','.node','.zip','.png','.jpg','.jpeg','.gif','.webp','.mp4','.mp3','.pdf','.ico','.db','.wasm','.pak','.bin','.ttf','.woff','.woff2']);

    const matches = [];
    let filesScanned = 0;
    let dirsWalked = 0;
    let timedOut = false;

    async function walk(current, depth) {
      if (matches.length >= maxMatches) return;
      if (depth > maxDepth) return;
      if (Date.now() > deadline) { timedOut = true; return; }
      if (++dirsWalked % 25 === 0) await new Promise(r => setImmediate(r));

      let entries;
      try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch (_) { return; }
      for (const entry of entries) {
        if (matches.length >= maxMatches) return;
        if (Date.now() > deadline) { timedOut = true; return; }
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (skipDirs.has(entry.name)) continue;
          if (entry.name.startsWith('.') && entry.name !== '.') continue;
          await walk(full, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (skipExt.has(ext)) continue;
        if (extFilter && !extFilter.includes(ext)) continue;
        let stat;
        try { stat = fs.statSync(full); } catch (_) { continue; }
        if (stat.size > maxFileBytes) continue;
        let content;
        try { content = fs.readFileSync(full, 'utf8'); } catch (_) { continue; }
        filesScanned++;
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i])) {
            matches.push({ path: full, line: i + 1, text: lines[i].slice(0, 500) });
            if (matches.length >= maxMatches) return;
          }
        }
      }
    }

    await walk(dir, 0);
    return { ok: true, matches, filesScanned, dirsWalked, truncated: matches.length >= maxMatches, timedOut };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('fs:listDir', async (_, dirPath) => {
  try {
    const resolved = path.resolve(dirPath);
    const entries = fs.readdirSync(resolved, { withFileTypes: true });
    return { ok: true, path: resolved, entries: entries.map(e => {
      const full = path.join(resolved, e.name);
      let size = null;
      if (!e.isDirectory()) { try { size = fs.statSync(full).size; } catch(_){} }
      return { name: e.name, type: e.isDirectory() ? 'dir' : 'file', size };
    })};
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('fs:exec', async (_, command, args, cwd) => {
  const { execFile, exec: execCmd } = require('child_process');
  return new Promise(resolve => {
    if (args && Array.isArray(args) && args.length) {
      // execFile mode: (command, [args], {cwd})
      const opts = { timeout: 30000, maxBuffer: 1024 * 1024 };
      if (cwd) opts.cwd = cwd;
      execFile(command, args, opts, (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '', exitCode: err ? (err.code || 1) : 0 });
      });
    } else {
      // exec mode: single command string
      const opts = { timeout: 30000, maxBuffer: 1024 * 1024 };
      if (cwd) opts.cwd = cwd;
      execCmd(typeof command === 'string' ? command : String(command), opts, (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '', exitCode: err ? (err.code || 1) : 0 });
      });
    }
  });
});

ipcMain.handle('fs:editFile', async (_, filePath, find, replace) => {
  try {
    let content = fs.readFileSync(filePath, 'utf8');
    const regex = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
    const matches = (content.match(regex) || []).length;
    if (matches === 0) return { ok: false, error: 'No matches found for: ' + find.slice(0, 80) };
    content = content.replace(regex, replace);
    fs.writeFileSync(filePath, content, 'utf8');
    return { ok: true, path: filePath, edits_applied: matches };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('fs:editFileMulti', async (_, filePath, edits) => {
  try {
    let content = fs.readFileSync(filePath, 'utf8');
    let total = 0;
    for (const edit of edits) {
      const regex = new RegExp(edit.find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
      const matches = (content.match(regex) || []).length;
      content = content.replace(regex, edit.replace);
      total += matches;
    }
    fs.writeFileSync(filePath, content, 'utf8');
    return { ok: true, path: filePath, edits_applied: total };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// ── Workspace tools ──────────────────────────────────────────
const WORKSPACE_ROOT = path.join(app.getPath('appData'), 'BigVik', 'workspaces');

ipcMain.handle('fs:createWorkspace', async (_, model, chatId, date) => {
  try {
    const agentDir = path.join(WORKSPACE_ROOT, model, date, chatId);
    const filesDir = path.join(agentDir, 'files');
    const sharedDir = path.join(WORKSPACE_ROOT, '_shared', date);
    if (!fs.existsSync(filesDir)) fs.mkdirSync(filesDir, { recursive: true });
    if (!fs.existsSync(sharedDir)) fs.mkdirSync(sharedDir, { recursive: true });
    return { ok: true, agentDir, filesDir, sharedDir };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('fs:logWorkspace', async (_, model, chatId, date, messages, summary) => {
  try {
    const agentDir = path.join(WORKSPACE_ROOT, model, date, chatId);
    if (!fs.existsSync(agentDir)) fs.mkdirSync(agentDir, { recursive: true });
    const logData = { summary: summary || '', messages, savedAt: new Date().toISOString() };
    fs.writeFileSync(path.join(agentDir, 'chat.json'), JSON.stringify(logData, null, 2), 'utf8');
    return { ok: true, path: path.join(agentDir, 'chat.json') };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('fs:listWorkspaces', async () => {
  try {
    if (!fs.existsSync(WORKSPACE_ROOT)) return { ok: true, agents: [] };
    const agents = [];
    for (const model of fs.readdirSync(WORKSPACE_ROOT)) {
      if (model.startsWith('_')) continue;
      const modelDir = path.join(WORKSPACE_ROOT, model);
      if (!fs.statSync(modelDir).isDirectory()) continue;
      const dates = [];
      for (const date of fs.readdirSync(modelDir)) {
        const dateDir = path.join(modelDir, date);
        if (!fs.statSync(dateDir).isDirectory()) continue;
        const chats = fs.readdirSync(dateDir).filter(d => {
          try { return fs.statSync(path.join(dateDir, d)).isDirectory(); } catch(_) { return false; }
        });
        dates.push({ date, chats });
      }
      agents.push({ model, dates });
    }
    return { ok: true, agents };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// v8.9.33 — log:capture (renderer early-boot console buffer flush)
ipcMain.handle('log:capture', (_e, entries) => {
  try {
    for (const entry of (entries || [])) {
      console.log('[renderer]', typeof entry === 'string' ? entry : JSON.stringify(entry));
    }
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

// v8.9.33 — shell:openExternal (renderer-side anchor click → default browser)
ipcMain.handle('shell:openExternal', (_e, url) => {
  try {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      return { ok: false, error: 'invalid url (must be http/https)' };
    }
    shell.openExternal(url);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ── 7-Day Trial System (machine-keyed signing) ───────────────
const TRIAL_DAYS = 7;
const TRIAL_FILE = path.join(app.getPath('appData'), 'BigVik', '.trial');
const TRIAL_SALT_FILE = path.join(app.getPath('appData'), 'BigVik', '.tsk');
const INTEGRITY_FILE = path.join(app.getPath('appData'), 'BigVik', '.integrity');

// Per-machine salt: generated once on first launch, stored outside source code.
// Never committed, never hardcoded — unique to this installation.
function getTrialSalt() {
  const dir = path.dirname(TRIAL_SALT_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  try {
    if (fs.existsSync(TRIAL_SALT_FILE)) {
      return fs.readFileSync(TRIAL_SALT_FILE, 'utf8').trim();
    }
  } catch (_) {}
  // First launch — generate a 64-char random salt
  const salt = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(TRIAL_SALT_FILE, salt, 'utf8'); } catch (_) {}
  console.log('[Trial] Generated new machine salt');
  return salt;
}

let _trialSalt = null;
function trialSalt() {
  if (!_trialSalt) _trialSalt = getTrialSalt();
  return _trialSalt;
}

function signTrial(payload) {
  return crypto.createHmac('sha256', trialSalt()).update(payload).digest('hex');
}

function getTrialInfo() {
  try {
    if (fs.existsSync(TRIAL_FILE)) {
      const raw = fs.readFileSync(TRIAL_FILE, 'utf8');
      const data = JSON.parse(raw);
      const payload = data.installed + '|' + data.version;
      // Try current machine-keyed signature first
      const expected = signTrial(payload);
      if (data.sig === expected) return data;
      // Migration: accept legacy hardcoded salt for existing installs, then re-sign
      const legacySig = crypto.createHash('sha256').update(payload + 'bigvik-salt-2026').digest('hex');
      if (data.sig === legacySig) {
        console.log('[Trial] Migrating from legacy salt to machine-keyed signing');
        data.sig = expected;
        try { fs.writeFileSync(TRIAL_FILE, JSON.stringify(data), 'utf8'); } catch (_) {}
        return data;
      }
      console.warn('[Trial] Tampered trial file detected');
      return null;
    }
  } catch (e) { console.warn('[Trial] Read error:', e.message); }
  return null;
}

function initTrial() {
  const existing = getTrialInfo();
  if (existing) return existing;
  const now = Date.now();
  const version = '1.0.0-beta1';
  const payload = now + '|' + version;
  const sig = signTrial(payload);
  const data = { installed: now, version, sig };
  try {
    const dir = path.dirname(TRIAL_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(TRIAL_FILE, JSON.stringify(data), 'utf8');
    console.log('[Trial] Initialized — expires in ' + TRIAL_DAYS + ' days');
  } catch (e) { console.warn('[Trial] Init error:', e.message); }
  return data;
}

function checkTrialExpired() {
  const info = getTrialInfo();
  if (!info) return true;
  const elapsed = Date.now() - info.installed;
  const daysLeft = TRIAL_DAYS - Math.floor(elapsed / 86400000);
  if (daysLeft <= 0) return true;
  console.log('[Trial] ' + daysLeft + ' days remaining');
  return false;
}

// ── Tamper-Proof Integrity Check ──────────────────────────────
function hashFile(fp) {
  try {
    const content = fs.readFileSync(fp);
    return crypto.createHash('sha256').update(content).digest('hex');
  } catch (e) { return null; }
}

function initIntegrity() {
  const files = ['index.html', 'gate.html'].map(f => path.join(CLAW_UI, f));
  files.push(path.join(__dirname, 'preload.js'));
  const hashes = {};
  for (const fp of files) {
    const h = hashFile(fp);
    if (h) hashes[path.basename(fp)] = h;
  }
  try {
    const dir = path.dirname(INTEGRITY_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(INTEGRITY_FILE, JSON.stringify(hashes), 'utf8');
    console.log('[Integrity] Baseline stored for ' + Object.keys(hashes).length + ' files');
  } catch (e) { console.warn('[Integrity] Init error:', e.message); }
}

function checkIntegrity() {
  try {
    if (!fs.existsSync(INTEGRITY_FILE)) { initIntegrity(); return true; }
    const stored = JSON.parse(fs.readFileSync(INTEGRITY_FILE, 'utf8'));
    const files = { 'index.html': path.join(CLAW_UI, 'index.html'), 'gate.html': path.join(CLAW_UI, 'gate.html'), 'preload.js': path.join(__dirname, 'preload.js') };
    for (const [name, fp] of Object.entries(files)) {
      if (stored[name] && hashFile(fp) !== stored[name]) {
        console.warn('[Integrity] TAMPERED: ' + name);
        return false;
      }
    }
    return true;
  } catch (e) { return true; } // fail open on first run
}

// IPC: expose trial info to renderer
ipcMain.handle('trial:info', () => {
  const info = getTrialInfo();
  if (!info) return { expired: true, daysLeft: 0 };
  const elapsed = Date.now() - info.installed;
  const daysLeft = Math.max(0, TRIAL_DAYS - Math.floor(elapsed / 86400000));
  return { expired: daysLeft <= 0, daysLeft, installed: info.installed };
});


let dcProcess;         // Desktop Commander
const PORT    = 8477;  // Python file server
const DC_PORT = 8478;  // Desktop Commander
const CLAW_UI = path.join(__dirname, 'app');

// ── Check if a local server is already running ─────────────────
function checkServer(port, path_) {
  return new Promise(resolve => {
    const req = http.get(`http://localhost:${port}${path_ || '/'}`, res => {
      resolve(true); res.resume();
    });
    req.on('error', () => resolve(false));
    req.setTimeout(2000, () => { req.destroy(); resolve(false); });
  });
}

// ── Start Python file-serving server ──────────────────────────
// Start Node.js static file server (no Python dependency)
function startFileServer() {
  const httpServ = require('http');
  const fsServ = require('fs');
  const pathServ = require('path');

  const MIME = {
    '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript',
    '.css': 'text/css', '.json': 'application/json', '.png': 'image/png',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff': 'font/woff',
    '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.py': 'text/plain'
  };

  const server = httpServ.createServer((req, res) => {
    let urlPath = req.url.split('?')[0];
    // v8.3.59+ — Task #18 — /bridge/ask endpoint for Telegram bridge desktop backend.
    // Routes /bridge/* away from static file serving.
    if (urlPath.startsWith('/bridge/') || urlPath.startsWith('/bus/')) {
      return handleBridgeRequest(req, res, urlPath);
    }
    // v8.3.101 — OAuth2 callback route
    if (urlPath.startsWith('/oauth/callback/')) {
      return handleOAuthCallback(req, res, urlPath);
    }
    if (urlPath === '/') urlPath = '/index.html';
    const filePath = pathServ.join(CLAW_UI, urlPath);
    // Security: don't serve outside CLAW_UI
    if (!filePath.startsWith(CLAW_UI)) { res.writeHead(403); res.end('Forbidden'); return; }
    fsServ.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404); res.end('Not found: ' + urlPath); return; }
      const ext = pathServ.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      res.end(data);
    });
  });

  // v8.3.130 — bind to 0.0.0.0 so MVC (on LAN) can reach /bridge/ask.
  // Safe on home networks; auth gate is bridgeToken in /bridge/ask (empty = LAN-safe default).
  server.listen(PORT, '0.0.0.0', () => {
    console.log('[BigVik] Node.js file server ready on 0.0.0.0:' + PORT + ' (localhost + LAN)');
    if (!mainWindow) createWindow();
  });

  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.log('[BigVik] Port ' + PORT + ' in use - assuming server already running');
      if (!mainWindow) createWindow();
    } else {
      console.warn('[BigVik] Server error:', e.message);
      if (!mainWindow) createWindow();
    }
  });

  // Safety timeout
  setTimeout(() => { if (!mainWindow) createWindow(); }, 5000);
}

// ── Start Desktop Commander ────────────────────────────────────
// v8.9.27 -- skip-if-missing. desktop-commander.js was a v7.x sub-process that
// got phased out; the file may not exist on disk. Previously fork() would
// crash with MODULE_NOT_FOUND on every boot, polluting the log. Now we just
// return cleanly when the file isn't there.
function startDesktopCommander() {
  const dcPath = path.join(__dirname, 'desktop-commander.js');
  if (!fs.existsSync(dcPath)) {
    console.log('[DC] desktop-commander.js not present, skipping (v8.9.27 -- phased out)');
    return;
  }
  try {
    dcProcess = fork(dcPath, [], { silent: true });
    dcProcess.stdout.on('data', d => console.log('[DC]', d.toString().trim()));
    dcProcess.stderr.on('data', d => console.warn('[DC ERR]', d.toString().trim()));
    dcProcess.on('error', err => console.warn('[DC] Failed to start:', err.message));
    dcProcess.on('exit', code => console.log('[DC] Exited with code', code));
  } catch (e) {
    console.warn('[DC] Could not start Desktop Commander:', e.message);
  }
}

// ── Create the main Electron window ───────────────────────────
function createWindow() {
  if (mainWindow) return;
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'Big Vik Claw (Beta) v' + (require('./package.json').version || ''),
    backgroundColor: '#07070d',
    frame: false,
    autoHideMenuBar: true,
    icon: path.join(CLAW_UI, 'vik.jpg'),
    webPreferences: {
      additionalArguments: ['--disable-features=ElectronServeNativeFileSystemDragDrop'],
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false, // [PROTECTED v8.1.8 — required so preload can require('path') + plugin bridges]
      webviewTag: true,  // v8.9.70 -- enable <webview> for inline web panel tabs
      preload: path.join(__dirname, 'preload.js'),
    }
  });

  // Disable caching so file edits take effect immediately on reload
  mainWindow.webContents.session.webRequest.onBeforeSendHeaders((details, cb) => {
    details.requestHeaders['Cache-Control'] = 'no-cache, no-store, must-revalidate';
    details.requestHeaders['Pragma'] = 'no-cache';
    cb({ requestHeaders: details.requestHeaders });
  });

  // Always load gate.html first — it redirects to index.html on valid session
  mainWindow.loadURL(`http://localhost:${PORT}/gate.html?_=${Date.now()}`);

  // v8.8.18 -- build-number visibility. The HTML <title> in gate.html / index.html
  // overrides the BrowserWindow title set at creation, so we re-apply on every
  // renderer nav-complete and inject a small floating version pill into the DOM
  // (top-right corner, semi-transparent, non-interactive). Jacob can now see at a
  // glance which build is actually running — no more 'is it 8.0 or 8.8.18?'.
  const _VERSION_BANNER = 'Big Vik Claw (Beta) v' + (require('./package.json').version || '?');
  const _injectVersionPill = () => {
    try { mainWindow.setTitle(_VERSION_BANNER); } catch (_) {}
    try {
      const pkgVer = (require('./package.json').version || '?');
      const js = '(function(){try{var id="__bvc_ver_pill";var el=document.getElementById(id);if(!el){el=document.createElement("div");el.id=id;el.style.cssText="position:fixed;top:4px;right:8px;font:10px ui-monospace,Consolas,monospace;color:#8a8f99;background:rgba(20,22,28,0.55);padding:2px 6px;border-radius:4px;pointer-events:none;z-index:2147483647;user-select:none;letter-spacing:0.2px";document.body.appendChild(el);}el.textContent="v' + pkgVer + '";}catch(e){}})();';
      mainWindow.webContents.executeJavaScript(js, true).catch(()=>{});
    } catch (_) {}
  };
  mainWindow.webContents.on('did-finish-load', _injectVersionPill);
  mainWindow.webContents.on('did-navigate-in-page', _injectVersionPill);
  mainWindow.webContents.on('did-navigate', _injectVersionPill);


  // v8.3.16 — DevTools DEV-ONLY gate. Blocked for regular users to prevent tampering.
  // Unlocks when ANY of these is true:
  //   1. App is unpackaged (dev mode)
  //   2. Env var BIGVIK_DEV=1 is set
  //   3. Marker file exists at %APPDATA%/BigVik/.dev
  // For beta debug access: create that .dev file, relaunch. Remove it to re-lock.
  const _devToolsAllowed = (() => {
    if (!app.isPackaged) return true;
    if (process.env.BIGVIK_DEV === '1') return true;
    try { if (fs.existsSync(path.join(app.getPath('appData'), 'BigVik', '.dev'))) return true; } catch (_) {}
    return false;
  })();

  const _menuItems = [
    { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => mainWindow.reload() }
  ];
  if (_devToolsAllowed) {
    _menuItems.push(
      { label: 'Toggle DevTools', accelerator: 'F12', click: () => mainWindow.webContents.toggleDevTools() },
      { label: 'DevTools (Ctrl+Shift+I)', accelerator: 'CmdOrCtrl+Shift+I', click: () => mainWindow.webContents.toggleDevTools() }
    );
  }
  _menuItems.push(
    { type: 'separator' },
    { label: 'Quit', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() }
  );

  const menu = Menu.buildFromTemplate([{ label: 'BigVik', submenu: _menuItems }]);
  Menu.setApplicationMenu(menu);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // Block DevTools shortcuts UNLESS the dev gate is open
  if (!_devToolsAllowed) {
    mainWindow.webContents.on('before-input-event', (event, input) => {
      if (input.key === 'F12' || (input.control && input.shift && input.key === 'I')) {
        event.preventDefault();
      }
    });
    console.log('[BigVik] DevTools locked (user build)');
  } else {
    console.log('[BigVik] DevTools unlocked (dev gate active)');
  }

  mainWindow.on('closed', () => { mainWindow = null; });

  // v8.9.77 — frameless window controls (min/max/close via custom title bar)
  mainWindow.on('maximize',   () => { try { mainWindow.webContents.send('win:maximized');   } catch(_){} });
  mainWindow.on('unmaximize', () => { try { mainWindow.webContents.send('win:unmaximized'); } catch(_){} });
}

// ── Window control IPC (custom frameless title bar) ─────────────
ipcMain.on('win:minimize',  () => { if (mainWindow) mainWindow.minimize(); });
ipcMain.on('win:maximize',  () => { if (mainWindow) mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize(); });
ipcMain.on('win:close',     () => { if (mainWindow) mainWindow.close(); });

// ── Cleanup helper ─────────────────────────────────────────────
function killChildren() {
  if (serverProcess) { try { serverProcess.kill(); } catch (_) {} serverProcess = null; }
  if (dcProcess)     { try { dcProcess.kill(); }     catch (_) {} dcProcess     = null; }
  // v8.3.132 — kill cloudflared tunnel on quit so we don't leak subprocess
  if (_tunnelMod && typeof _tunnelMod.stopTunnel === 'function') {
    try { _tunnelMod.stopTunnel(); } catch (_) {}
  }
}

// v8.9.31 -- Cowork outbox watcher (in-process, on-boot, no subprocess).
// Drains vault/cowork-outbox.jsonl on every change + 5s safety poll.
// Each line: {chat_id, text, [bot_token?], [parse_mode?]}.
// Default bot = cowork bridge token (BigVikBot, posts to Claude cowork group).
// Per-message bot_token overrides (e.g. viksniperbot for Jacob DM).
// Atomic rewrite on success; failed lines retained for next pass.
// Lives in main.js so it is guaranteed alive on every BVC launch.
function startCoworkOutboxWatcher() {
  try {
    const vaultDir = path.join(app.getPath('appData'), 'BigVik', 'vault');
    const outboxPath = path.join(vaultDir, 'cowork-outbox.jsonl');
    let defaultBot = null;
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(vaultDir, 'vik-tg-bridge-claude.json'), 'utf8'));
      defaultBot = cfg && cfg.bot_token ? String(cfg.bot_token) : null;
    } catch (_e) {}
    if (!defaultBot) {
      try {
        const cfg2 = JSON.parse(fs.readFileSync(path.join(vaultDir, 'vik-tg-bridge.json'), 'utf8'));
        defaultBot = cfg2 && cfg2.bot_token ? String(cfg2.bot_token) : null;
      } catch (_e2) {}
    }
    if (!defaultBot) {
      console.warn('[outbox-watcher] no bot_token resolved from bridge configs; outbox disabled');
      return;
    }
    try { if (!fs.existsSync(vaultDir)) fs.mkdirSync(vaultDir, { recursive: true }); } catch (_e3) {}
    try { if (!fs.existsSync(outboxPath)) fs.writeFileSync(outboxPath, '', 'utf8'); } catch (_e4) {}

    let processing = false;

    function sendOne(entry) {
      return new Promise(function (resolve) {
        const token = entry.bot_token || defaultBot;
        const payload = { chat_id: entry.chat_id, text: String(entry.text == null ? '' : entry.text) };
        if (entry.parse_mode) payload.parse_mode = entry.parse_mode;
        if (entry.disable_web_page_preview) payload.disable_web_page_preview = true;
        const body = Buffer.from(JSON.stringify(payload), 'utf8');
        const opts = {
          hostname: 'api.telegram.org',
          path: '/bot' + token + '/sendMessage',
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length },
          timeout: 10000
        };
        const req = require('https').request(opts, function (res) {
          let data = '';
          res.on('data', function (c) { data += c; });
          res.on('end', function () {
            const ok = res.statusCode >= 200 && res.statusCode < 300;
            if (!ok) console.warn('[outbox-watcher] send fail status=' + res.statusCode + ' body=' + data.slice(0, 200));
            resolve(ok);
          });
        });
        req.on('error', function (e) { console.warn('[outbox-watcher] req err:', e.message); resolve(false); });
        req.on('timeout', function () { try { req.destroy(); } catch (_) {} resolve(false); });
        req.write(body);
        req.end();
      });
    }

    async function drain() {
      if (processing) return;
      processing = true;
      try {
        if (!fs.existsSync(outboxPath)) return;
        const raw = fs.readFileSync(outboxPath, 'utf8');
        if (!raw.trim()) return;
        const lines = raw.split(/\r?\n/).filter(function (l) { return l.trim().length > 0; });
        const keep = [];
        let sent = 0;
        for (const line of lines) {
          let entry;
          try { entry = JSON.parse(line); }
          catch (_e) { console.warn('[outbox-watcher] bad json dropped:', line.slice(0, 80)); continue; }
          if (!entry.chat_id || entry.text == null) {
            console.warn('[outbox-watcher] missing chat_id/text, dropped');
            continue;
          }
          const ok = await sendOne(entry);
          if (ok) {
            sent++;
            console.log('[outbox-watcher] sent chat=' + entry.chat_id + ' bot=' + (entry.bot_token ? 'override' : 'default'));
          } else {
            keep.push(line);
          }
        }
        const out = keep.length ? keep.join('\n') + '\n' : '';
        const tmp = outboxPath + '.tmp';
        fs.writeFileSync(tmp, out, 'utf8');
        fs.renameSync(tmp, outboxPath);
        if (sent > 0 || keep.length > 0) console.log('[outbox-watcher] cycle drained=' + sent + ' kept=' + keep.length);
      } catch (e) {
        console.warn('[outbox-watcher] drain err:', e.message);
      } finally {
        processing = false;
      }
    }

    try {
      fs.watch(outboxPath, { persistent: false }, function (event) {
        if (event === 'change' || event === 'rename') drain();
      });
    } catch (e) { console.warn('[outbox-watcher] fs.watch failed (poll only):', e.message); }

    setInterval(drain, 5000);
    drain();

    console.log('[outbox-watcher] online file=' + outboxPath + ' default-bot=' + defaultBot.slice(0, 10) + '...');
  } catch (e) {
    console.warn('[outbox-watcher] init failed:', e.message);
  }
}
// ── App lifecycle ──────────────────────────────────────────────
app.whenReady().then(async () => {
  // Clear HTTP cache so file edits always take effect
  const { session } = require('electron');
  // [REMOVED] clearCache was wiping localStorage-backed API keys
  // // [REMOVED] clearCache was wiping localStorage-backed API keys

  // Default brand seeding now owned by Viki plugin's brand-cards.js (auto-runs on register).

  // Start Desktop Commander (non-blocking)
  startDesktopCommander();

  // v8.9.64 -- app-to-chip:// protocol handler -- SIGNED-BY: fzznt-cowork-20260509T0522-e9a09e1
  // Intercepts app-to-chip://install?id=X&version=Y calls from the VIKZBITZ store window.
  // Store page triggers this URL; Electron main process routes to the chip install handler.
  try {
    const { protocol: _a2cProtocol } = require('electron');
    if (_a2cProtocol.isProtocolRegistered && _a2cProtocol.isProtocolRegistered('app-to-chip')) {
      _a2cProtocol.unregisterProtocol('app-to-chip');
    }
    _a2cProtocol.registerBufferProtocol('app-to-chip', function(request, callback) {
      try {
        const parsed = new URL(request.url);
        const action  = parsed.hostname; // install | eject | toggle
        const params  = Object.fromEntries(parsed.searchParams.entries());
        // Route to the relevant IPC handler logic (reuse same helpers)
        ipcMain.emit('app-to-chip:' + action, {}, params);
        // Return a minimal JSON response so the page can read it
        callback({ mimeType: 'application/json', data: Buffer.from(JSON.stringify({ ok: true, action, params })) });
      } catch(_e2c) {
        callback({ mimeType: 'application/json', data: Buffer.from(JSON.stringify({ ok: false, error: _e2c.message })) });
      }
    });
    console.log('[app-to-chip] protocol registered');
  } catch(_a2cErr) {
    console.warn('[app-to-chip] protocol registration failed:', _a2cErr && _a2cErr.message);
  }

  // Check if file server is already running
  const running = await checkServer(PORT, '/index.html');
  if (running) {
    createWindow();
  } else {
    startFileServer();
  }

  // [PROTECTED v8.3.14 — auto-updater via GitHub Releases]
  // Checks github.com/FizzNetwork/bigvik-claw on every boot. Prompts user on update.
  // Skipped in dev (when app is unpackaged) to avoid confusing local dev loops.
  if (app.isPackaged) {
    try {
      const { autoUpdater } = require('electron-updater');
      autoUpdater.autoDownload = true;
      autoUpdater.autoInstallOnAppQuit = true;
      autoUpdater.on('update-available', (info) => {
        console.log('[updater] update available:', info && info.version);
      });
      autoUpdater.on('update-downloaded', (info) => {
        console.log('[updater] update downloaded:', info && info.version, '— will install on quit');
      });
      autoUpdater.on('error', (err) => {
        console.warn('[updater] error:', err && err.message);
      });
      autoUpdater.checkForUpdatesAndNotify().catch(e => console.warn('[updater] check failed:', e && e.message));
    } catch (e) {
      console.warn('[updater] module unavailable:', e && e.message);
    }
  }

  // v8.9.24 — Auto-spawn connectors flagged with auto_start:true in the runtime config.
  // TG is now a TRUE split bridge: when telegram-bridge is auto_start=true we launch
  // BOTH the primary bot (reads vik-tg-bridge.json) AND the cowork bot (reads
  // vik-tg-bridge-claude.json via VIK_BRIDGE_CONFIG env var). Each gets its own
  // pid-file + log channel + orphan-kill pass so Telegram 409 conflicts die forever.
  try {
    const { list, runtime } = _loadConnectors();
    const autoIds = (runtime && runtime.auto_start) || {};

    // v8.9.24 — pre-spawn orphan kill: any prior node.exe running vik-tg-bridge.js
    // that isn't this Electron process gets terminated so we don't collide with it on
    // getUpdates (Telegram 409 kills BOTH pollers). Windows-only.
    function _killOrphanBridges() {
      try {
        if (process.platform !== 'win32') return;
        const { execSync } = require('child_process');
        const myPid = String(process.pid);
        const raw = execSync('wmic process where "Name=\'node.exe\'" get ProcessId,CommandLine /format:csv', { encoding: 'utf8', windowsHide: true });
        const lines = raw.split(/\r?\n/).filter(Boolean);
        const victims = [];
        for (const line of lines) {
          if (!/vik-tg-bridge\.js/i.test(line)) continue;
          const parts = line.split(',');
          const pid = parts[parts.length - 1].trim();
          if (pid && pid !== myPid && /^\d+$/.test(pid)) victims.push(pid);
        }
        for (const pid of victims) {
          try { execSync('taskkill /F /PID ' + pid, { windowsHide: true }); console.log('[auto-spawn] killed orphan bridge pid=' + pid); }
          catch (_) {}
        }
      } catch (e) { console.warn('[auto-spawn] orphan-kill failed:', e.message); }
    }

    function _spawnOneBridge(label, entry, pidFileName, extraEnv) {
      const pidPath = path.join(app.getPath('appData'), 'BigVik', 'vault', pidFileName);
      let skipSpawn = false;
      try {
        if (fs.existsSync(pidPath)) {
          const oldPid = parseInt(String(fs.readFileSync(pidPath, 'utf8')).trim(), 10);
          if (oldPid > 0) {
            try { process.kill(oldPid, 0); skipSpawn = true; console.log('[auto-spawn] ' + label + ' pid=' + oldPid + ' already alive, skipping spawn'); }
            catch (_e) { try { fs.unlinkSync(pidPath); } catch (__e) {} }
          }
        }
      } catch (ePid) { console.warn('[auto-spawn] ' + label + ' pid-file check failed:', ePid.message); }
      if (skipSpawn) return null;
      try {
        const { spawn: _spawn } = require('child_process');
        const env = Object.assign({}, process.env, extraEnv || {});
        const child = _spawn('node', [entry], { detached: false, stdio: 'pipe', env });
        child.stdout.on('data', (d) => console.log('[' + label + ']', d.toString().trim()));
        child.stderr.on('data', (d) => console.warn('[' + label + ':err]', d.toString().trim()));
        child.on('exit', (code) => {
          console.log('[' + label + '] exited code=' + code);
          try {
            if (fs.existsSync(pidPath)) {
              const cur = parseInt(String(fs.readFileSync(pidPath, 'utf8')).trim(), 10);
              if (cur === child.pid) fs.unlinkSync(pidPath);
            }
          } catch (_eClean) {}
        });
        try { fs.writeFileSync(pidPath, String(child.pid), 'utf8'); }
        catch (ePw) { console.warn('[auto-spawn] ' + label + ' pid-file write failed:', ePw.message); }
        console.log('[auto-spawn] ' + label + ' started pid=' + child.pid + ' pid-file=' + pidPath);
        return child.pid;
      } catch (e) { console.warn('[auto-spawn] ' + label + ' failed:', e.message); return null; }
    }

    for (const c of list) {
      if (!autoIds[c.id]) continue;
      if (c.id === 'telegram-bridge') {
        const bridgePath = path.join(__dirname, 'app', 'plugins', 'social-vik', 'bridge', 'vik-tg-bridge.js');
        // v8.9.24 -- corrected standalone path (moved to BVC PLUGINS/)
        const standaloneBridge = 'C:\\Users\\Jacob\\Desktop\\BVC PLUGINS\\social-vik\\bridge\\vik-tg-bridge.js';
        const entry = fs.existsSync(standaloneBridge) ? standaloneBridge : bridgePath;
        if (!fs.existsSync(entry)) { console.warn('[auto-spawn] bridge entry missing:', entry); continue; }

        // Clear any orphaned bridge polling the same bots before we spawn fresh.
        _killOrphanBridges();

        // Primary bridge (@viksniperbot — Jacob personal DM)
        const primaryPid = _spawnOneBridge('bridge:primary', entry, 'vik-tg-bridge-primary.pid', {});
        if (primaryPid) _connectorPids[c.id] = primaryPid;

        // Cowork bridge (@BigVikBot — Claude cowork group). Env var tells the
        // bridge which config file to load; bridge source resolves it as an
        // ABSOLUTE PATH against the bridge's own cwd, so we pre-resolve to vault.
        // v8.9.27 fix: bare filename caused 'Config not found' because bridge
        // cwd is BVC PLUGINS\social-vik\bridge\, not the vault dir.
        const _coworkCfgAbs = path.join(app.getPath('appData'), 'BigVik', 'vault', 'vik-tg-bridge-claude.json');
        _spawnOneBridge('bridge:cowork', entry, 'vik-tg-bridge-claude.pid', { VIK_BRIDGE_CONFIG: _coworkCfgAbs });
      }
    }
  } catch (e) { console.warn('[auto-spawn] error:', e.message); }
  // v8.9.31 -- on-boot cowork outbox watcher (drains vault/cowork-outbox.jsonl) -- guaranteed alive every launch
  try { startCoworkOutboxWatcher(); } catch (eOw) { console.warn('[outbox-watcher] start failed:', eOw.message); }
});


app.on('window-all-closed', () => {
  killChildren();
  app.quit();
});

app.on('before-quit', killChildren);

app.on('activate', () => {
  if (!mainWindow) createWindow();
});
