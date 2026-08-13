// Preload - keeps contextIsolation enabled for security
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('bigvik', {
  platform: process.platform,
  isElectron: true,
  // Vault (key persistence)
  vaultSave: (keys) => ipcRenderer.invoke('vault:save', keys),
  vaultLoad: () => ipcRenderer.invoke('vault:load'),
  // Web (bypass CORS — runs in main process)
  webSearch: (query) => ipcRenderer.invoke('web:search', query),
  webFetch: (url) => ipcRenderer.invoke('web:fetch', url),
  // File system
  readFile: (filePath) => ipcRenderer.invoke('fs:readFile', filePath),
  writeFile: (filePath, content) => ipcRenderer.invoke('fs:writeFile', filePath, content),
  listDir: (dirPath) => ipcRenderer.invoke('fs:listDir', dirPath),
  // v8.3.39 — recursive content search
  search: (opts) => ipcRenderer.invoke('fs:search', opts),
  // v8.3.40 — recursive filename search
  find: (opts) => ipcRenderer.invoke('fs:find', opts),
  exec: (command, args, cwd) => ipcRenderer.invoke('fs:exec', command, args, cwd),
  // File editing
  editFile: (filePath, find, replace) => ipcRenderer.invoke('fs:editFile', filePath, find, replace),
  editFileMulti: (filePath, edits) => ipcRenderer.invoke('fs:editFileMulti', filePath, edits),
  // Workspaces
  createWorkspace: (model, chatId, date) => ipcRenderer.invoke('fs:createWorkspace', model, chatId, date),
  logWorkspace: (model, chatId, date, msgs, summary) => ipcRenderer.invoke('fs:logWorkspace', model, chatId, date, msgs, summary),
  listWorkspaces: () => ipcRenderer.invoke('fs:listWorkspaces'),
  // v8.9.33 — early-boot console buffer flush + external link opener
  log: (entries) => ipcRenderer.invoke('log:capture', entries),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  // v8.9.90 — cockpit window toggle (Ctrl+Shift+C renderer shortcut)
  cockpitToggle: () => ipcRenderer.invoke('cockpit:toggle'),
});

// Trial info for renderer
contextBridge.exposeInMainWorld('trial', {
  getInfo: () => ipcRenderer.invoke('trial:info')
});

// Viki-Shared joint ledger bridge.
// Renderer (BVC plugin SocialVikManager) calls window.vikShared.*
// Spec: PLANS/2026-05-11_SPEC_viki-shared-folder-arc.md
// Added by fzznt-cowork-20260511T1405-951b297 on 2026-05-11.
contextBridge.exposeInMainWorld('vikShared', {
  read:        (kind) => ipcRenderer.invoke('viki-shared:read', kind),
  write:       (kind, data, writerId) => ipcRenderer.invoke('viki-shared:write', kind, data, writerId),
  mtime:       (kind) => ipcRenderer.invoke('viki-shared:mtime', kind),
  lastWriter:  () => ipcRenderer.invoke('viki-shared:lastWriter'),
  seedIfEmpty: (writerId) => ipcRenderer.invoke('viki-shared:seedIfEmpty', writerId),
  getPath:     () => ipcRenderer.invoke('viki-shared:getPath'),
  // v1.8.7: owner-tagged merge writes for bi-directional sync
  mergeWrite:  (kind, ownerTag, ownItems, writerId) => ipcRenderer.invoke('viki-shared:mergeWriteByOwner', kind, ownerTag, ownItems, writerId),
  readByOwner: (kind, ownerTag) => ipcRenderer.invoke('viki-shared:readByOwner', kind, ownerTag),
  tagUntagged: (kind, defaultOwner, writerId) => ipcRenderer.invoke('viki-shared:tagUntaggedItems', kind, defaultOwner, writerId)
});

// v8.3.25 — Task #16: Dev-unlock bridge. Same pattern as gate.html codes.
// unlock(code) -> { ok, reason, requiresRelaunch }
// status()     -> { packaged, envFlag, markerExists, markerPath }
// relock()     -> { ok }
contextBridge.exposeInMainWorld('devUnlock', {
  unlock: (code) => ipcRenderer.invoke('dev:unlock', code),
  status: () => ipcRenderer.invoke('dev:status'),
  relock: () => ipcRenderer.invoke('dev:relock')
});

// v8.9.85 -- BVC Panel queue bridge: lets preload-isolated plugin evals push
// panel specs that the main world's post-DOMContentLoaded drain picks up.
// Root: contextIsolation:true means preload window._bvcPanelQueue is a
// different object from the main world's -- the IIFE drain never sees it.
// Added by fzznt-cowork-20260511T1826-92e7580.
contextBridge.exposeInMainWorld('bvcPanelBridge', {
  getPanelQueue:   () => [...(window._bvcPanelQueue || [])],
  clearPanelQueue: () => { window._bvcPanelQueue = []; }
});

// v8.3.28 — Sprint 35: scheduler bridge.
// v8.3.30 — renamed 'scheduler' -> 'vikScheduler' to avoid Electron/global collision
// that aborted the whole preload. (Symptom: "Cannot bind an API on top of an existing
// property on the window object" + brand cards going empty because preload died.)
contextBridge.exposeInMainWorld('vikScheduler', {
  register: (post, fireAtIso) => ipcRenderer.invoke('scheduler:register', post, fireAtIso),
  list: () => ipcRenderer.invoke('scheduler:list'),
  cancel: (id) => ipcRenderer.invoke('scheduler:cancel', id)
});

// v8.3.35 — Sprint 32b: Ollama auto-detect bridge.
contextBridge.exposeInMainWorld('vikOllama', {
  probe:  () => ipcRenderer.invoke('ollama:probe'),
  start:  () => ipcRenderer.invoke('ollama:start'),  // v8.9.36
  stop:   () => ipcRenderer.invoke('ollama:stop'),   // v8.9.36
});

// v8.3.57 — Connector Registry bridge
contextBridge.exposeInMainWorld('vikConnectors', {
  list: () => ipcRenderer.invoke('connectors:list'),
  enable: (id, on) => ipcRenderer.invoke('connectors:enable', id, on),
  config: (id, patch) => ipcRenderer.invoke('connectors:config', id, patch),
  // v8.3.71 — lifecycle
  spawn: (id) => ipcRenderer.invoke('connectors:spawn', id),
  kill: (id) => ipcRenderer.invoke('connectors:kill', id),
  setAutoStart: (id, on) => ipcRenderer.invoke('connectors:set_auto_start', id, on),
  pidStatus: () => ipcRenderer.invoke('connectors:pid_status')
});

// v8.3.63 — Remote activity bridge. Main-process fires 'bridge:ghost' events
// when /bridge/ask is running so renderer can show a ghost overlay.
contextBridge.exposeInMainWorld('vikRemote', {
  onGhost: (cb) => { ipcRenderer.on('bridge:ghost', (_, payload) => cb(payload)); },
  // v8.3.118 — listen for external MCP tool calls so renderer can show toast/pill
  onToolCall:   (cb) => { ipcRenderer.on('bridge:tool_call',   (_, payload) => cb(payload)); },
  onToolResult: (cb) => { ipcRenderer.on('bridge:tool_result', (_, payload) => cb(payload)); }
});

// v8.3.103 — OAuth2 bridge
contextBridge.exposeInMainWorld('vikOAuth', {
  start:      (provider) => ipcRenderer.invoke('oauth:start', provider),
  status:     (provider) => ipcRenderer.invoke('oauth:status', provider),
  disconnect: (provider) => ipcRenderer.invoke('oauth:disconnect', provider),
  providers:  () => ipcRenderer.invoke('oauth:providers'),
  // v8.3.120 — brand-scoped (task #37a)
  startBranded:        (provider, brand) => ipcRenderer.invoke('oauth:start_branded', provider, brand),
  statusBranded:       (provider, brand) => ipcRenderer.invoke('oauth:status_branded', provider, brand),
  disconnectBranded:   (provider, brand) => ipcRenderer.invoke('oauth:disconnect_branded', provider, brand),
  listBrandConnections:(brand)           => ipcRenderer.invoke('oauth:list_brand_connections', brand),
  importToBrand:       (provider, brand) => ipcRenderer.invoke('oauth:import_to_brand', provider, brand),
  onConnected:(cb) => { ipcRenderer.on('oauth:connected', (_, payload) => cb(payload)); }
});

// v8.3.94 — Feedback pill bridge
contextBridge.exposeInMainWorld('vikFeedback', {
  save: (payload) => ipcRenderer.invoke('feedback:save', payload),
  count: () => ipcRenderer.invoke('feedback:count')
});

// v8.3.68 — Preview popout bridge
contextBridge.exposeInMainWorld('vikPopout', {
  open: () => ipcRenderer.invoke('preview:popout')
});

// v8.3.89 / v8.9.77 fix — vik-mcp-client renderer bridge.
// agent/index.js has no preload() export so the old approach always fell through to the stub.
// Now wired directly via IPC — matches the 6 handlers registered by agent/index.js register().
contextBridge.exposeInMainWorld('vikMcpClient', {
  listServers:  ()                   => ipcRenderer.invoke('mcp-client:list_servers'),
  listTools:    ()                   => ipcRenderer.invoke('mcp-client:list_tools'),
  start:        (id)                 => ipcRenderer.invoke('mcp-client:start', id),
  stop:         (id)                 => ipcRenderer.invoke('mcp-client:stop', id),
  callTool:     (server, tool, args) => ipcRenderer.invoke('mcp-client:call_tool', { server, tool, args: args || {} }),
  saveRegistry: (list)               => ipcRenderer.invoke('mcp-client:save_registry', list),
});

// v8.3.106 — oauth-tools bridge (window.vikTools). Falls back to stub if module missing.
try {
  const __pathOt = require('path');
  const otEntry = __pathOt.join(__dirname, 'app', 'plugins', 'oauth-tools.js');
  const otMod = require(otEntry);
  if (otMod && typeof otMod.preload === 'function') {
    contextBridge.exposeInMainWorld('vikTools', otMod.preload(ipcRenderer));
  }
} catch (e) {
  contextBridge.exposeInMainWorld('vikTools', {
    call: () => Promise.resolve({ ok: false, error: 'oauth-tools not loaded' }),
    list: () => Promise.resolve({ ok: false, error: 'oauth-tools not loaded' }),
    refresh: () => Promise.resolve({ ok: false, error: 'oauth-tools not loaded' })
  });
}

// v8.3.107 — app2app bridge (window.vikApp2App). Bidirectional agent toggle.
try {
  const __pathA2A = require('path');
  const a2aEntry = __pathA2A.join(__dirname, 'app', 'plugins', 'app2app.js');
  const a2aMod = require(a2aEntry);
  if (a2aMod && typeof a2aMod.preload === 'function') {
    contextBridge.exposeInMainWorld('vikApp2App', a2aMod.preload(ipcRenderer));
  }
} catch (e) {
  contextBridge.exposeInMainWorld('vikApp2App', {
    get: () => Promise.resolve({ ok: false, error: 'app2app not loaded' }),
    set: () => Promise.resolve({ ok: false, error: 'app2app not loaded' })
  });
}

// v8.3.128 — pair-qr bridge (window.vikPairQR). Generates QR code for MVC to scan.
contextBridge.exposeInMainWorld('vikPairQR', {
  getQR:      () => ipcRenderer.invoke('app2app:get-pair-qr'),
  getPayload: () => ipcRenderer.invoke('app2app:get-pair-payload')
});

// v8.3.132 — Cloudflare Tunnel bridge (window.vikTunnel). Flips pair URL to public
// trycloudflare.com URL so MVC reaches BVC from anywhere (not just home WiFi).
contextBridge.exposeInMainWorld('vikTunnel', {
  status: () => ipcRenderer.invoke('tunnel:status'),
  start:  () => ipcRenderer.invoke('tunnel:start'),
  stop:   () => ipcRenderer.invoke('tunnel:stop')
});

// v8.3.150 — Buddy Dock bridge (window.vikBuddy). Pin a URL, Vik drives it.
contextBridge.exposeInMainWorld('vikBuddy', {
  open:      (url, label, width) => ipcRenderer.invoke('buddy:open', { url, label, width }),
  close:     (id) => ipcRenderer.invoke('buddy:close', id),
  closeAll:  () => ipcRenderer.invoke('buddy:closeAll'),
  list:      () => ipcRenderer.invoke('buddy:list'),
  focus:     (id) => ipcRenderer.invoke('buddy:focus', id),
  resize:    (args) => ipcRenderer.invoke('buddy:resize', args || {}),
  navigate:  (id, url) => ipcRenderer.invoke('buddy:navigate', { id, url }),
  execute:   (id, js) => ipcRenderer.invoke('buddy:execute', { id, js }),
  read:      (id, selector) => ipcRenderer.invoke('buddy:read', { id, selector }),
  type:      (id, selector, text) => ipcRenderer.invoke('buddy:type', { id, selector, text }),
  click:     (id, selector) => ipcRenderer.invoke('buddy:click', { id, selector }),
  waitFor:   (id, selector, timeoutMs) => ipcRenderer.invoke('buddy:waitFor', { id, selector, timeoutMs }),
  // v8.9.32 -- restored 4 BREAK methods (vik) -- minimize/restore/reload/setMode
  minimize:  (id) => ipcRenderer.invoke('buddy:minimize', id),
  restore:   (id) => ipcRenderer.invoke('buddy:restore', id),
  reload:    (id) => ipcRenderer.invoke('buddy:reload', id),
  setMode:    (id, mode) => ipcRenderer.invoke('buddy:setMode', { id, mode }),
  // v8.9.35 -- buddy-mini-overlay methods
  getBounds:  (id) => ipcRenderer.invoke('buddy:getBounds', id),
  setMiniRect:(id, rect) => ipcRenderer.invoke('buddy:setMiniRect', { id, rect })
});

// v8.9.29 -- Local Buddy bridge (window.vikLocalBuddy). RESTORE of #112 (v8.8.15) which
// regressed during the v8.4.x bus/lift wiring. Without this expose, every renderer
// tool case for lbuddy_* short-circuits with the literal string 'vikLocalBuddy bridge
// missing (rebuild required)' which the LLM paraphrases as 'local buddy bridge is
// missing, you need to rebuild' (Jacob saw this in v8.9.28).
contextBridge.exposeInMainWorld('vikLocalBuddy', {
  listWindows:    () => ipcRenderer.invoke('lbuddy:list-windows'),
  listSnapped:    () => ipcRenderer.invoke('lbuddy:list-snapped'),
  listLaunchers:  () => ipcRenderer.invoke('lbuddy:list-launchers'),
  saveLauncher:   (args) => ipcRenderer.invoke('lbuddy:save-launcher', args || {}),
  clearLauncher:  (args) => ipcRenderer.invoke('lbuddy:clear-launcher', args || {}),
  snap:           (hwnd, side) => ipcRenderer.invoke('lbuddy:snap', { hwnd, side }),
  unsnap:         (hwnd) => ipcRenderer.invoke('lbuddy:unsnap', { hwnd }),
  launch:         (index) => ipcRenderer.invoke('lbuddy:launch', { index }),
  readTree:       (hwnd, limit) => ipcRenderer.invoke('lbuddy:read-tree', { hwnd, limit }),
  type:           (hwnd, text, opts) => ipcRenderer.invoke('lbuddy:type', Object.assign({ hwnd, text }, opts || {})),
  click:          (hwnd, match) => ipcRenderer.invoke('lbuddy:click', { hwnd, match })
});

// v8.9.29 -- vik-bus.js preload bridge (window.vikBus). RESTORE: bus IPC handlers
// were wired in v8.4.0 (#81) but never exposed via contextBridge, so every renderer
// tool case for bus_post/bus_stats/bus_tail/bus_filter has been silently returning
// 'vikBus bridge missing' since v8.4.0. Caught by wire-audit v0.3.
contextBridge.exposeInMainWorld('vikBus', {
  post:    (channel, payload) => ipcRenderer.invoke('bus:post', { channel, payload }),
  stats:   () => ipcRenderer.invoke('bus:stats'),
  channels:() => ipcRenderer.invoke('bus:channels'),
  tail:    (n) => ipcRenderer.invoke('bus:tail', { n }),
  filter:  (opts) => ipcRenderer.invoke('bus:filter', opts || {}),
  request: (channel, payload, timeoutMs) => ipcRenderer.invoke('bus:request', { channel, payload, timeoutMs })
});

// v8.9.29 -- vik-lift.js preload bridge (window.vikLift). RESTORE: lift IPC handlers
// were wired in v8.4.0 (#82) but never exposed. Tool cases lift_list/lift_start/
// lift_status/lift_cancel + the wallet_trade_start lift workflow all dead since
// v8.4.0. Caught by wire-audit v0.3.
contextBridge.exposeInMainWorld('vikLift', {
  list:        () => ipcRenderer.invoke('lift:list'),
  definitions: () => ipcRenderer.invoke('lift:definitions'),
  start:       (name, state, opts) => ipcRenderer.invoke('lift:start', { name, state, opts }),
  status:      (liftId) => ipcRenderer.invoke('lift:status', { liftId }),
  cancel:      (liftId) => ipcRenderer.invoke('lift:cancel', { liftId })
});

// v8.3.138 — Wallet bridge (window.vikWallet). Phantom-compatible multi-chain
// autonomous trader. v1 = scaffold (all handlers inert); v2 wires real chain RPC.
contextBridge.exposeInMainWorld('vikWallet', {
  status:          () => ipcRenderer.invoke('wallet:status'),
  // v8.3.148 — normalized arg pass-through so DevTools initSeed({password:'...'}) reaches the handler
  initSeed:        (payload) => ipcRenderer.invoke('wallet:init-seed', typeof payload === 'string' ? { password: payload } : (payload || {})),
  unlock:          (payload) => ipcRenderer.invoke('wallet:unlock',    typeof payload === 'string' ? { password: payload } : (payload || {})),
  lock:            () => ipcRenderer.invoke('wallet:lock'),
  resetVault:      (phrase) => ipcRenderer.invoke('wallet:reset-vault', { confirmationPhrase: phrase || '' }),
  getAddresses:    () => ipcRenderer.invoke('wallet:get-addresses'),
  getBalance:      (chain) => ipcRenderer.invoke('wallet:get-balance', chain),
  priceCheck:      (token, chain) => ipcRenderer.invoke('wallet:price-check', { token, chain }),
  liquidityCheck:  (token, chain, sizeUsd) => ipcRenderer.invoke('wallet:liquidity-check', { token, chain, sizeUsd }),
  riskScore:       (token, chain) => ipcRenderer.invoke('wallet:risk-score', { token, chain }),
  simulateSwap:    (params) => ipcRenderer.invoke('wallet:simulate-swap', params),
  executeSwap:     (params) => ipcRenderer.invoke('wallet:execute-swap', params),
  listTrades:      (filter) => ipcRenderer.invoke('wallet:list-trades', filter),
  // v8.9.33 — paired getter for set-rails
  getRails:        () => ipcRenderer.invoke('wallet:get-rails'),
  setRails:        (rails) => ipcRenderer.invoke('wallet:set-rails', rails),
  setAutonomous:   (on) => ipcRenderer.invoke('wallet:set-autonomous', on),
  withdrawAll:     (toAddress, chain) => ipcRenderer.invoke('wallet:withdraw-all', { toAddress, chain })
});

// v8.3.135 — Setup wizard bridge (window.vikSetup). First-run onboarding flow.
contextBridge.exposeInMainWorld('vikSetup', {
  status:        () => ipcRenderer.invoke('setup:status'),
  complete:      (payload) => ipcRenderer.invoke('setup:complete', payload),
  reset:         () => ipcRenderer.invoke('setup:reset'),
  detectOllama:  () => ipcRenderer.invoke('setup:detect-ollama')
});

// v8.3.127 — 1UP XP sync bridge (window.vikXpSync). Opt-in telemetry to stats.1upnetwork.xyz.
contextBridge.exposeInMainWorld('vikXpSync', {
  status:         () => ipcRenderer.invoke('xp-sync:status'),
  setEnabled:     (enabled) => ipcRenderer.invoke('xp-sync:set-enabled', enabled),
  award:          (action, meta) => ipcRenderer.invoke('xp-sync:award', action, meta),
  score:          () => ipcRenderer.invoke('xp-sync:score'),
  setIdentity:    (payload) => ipcRenderer.invoke('xp-sync:set-identity', payload),
  clearIdentity:  () => ipcRenderer.invoke('xp-sync:clear-identity')
});

// v8.3.83 — Claude Desktop MCP integration
contextBridge.exposeInMainWorld('vikMcp', {
  claudeStatus:    () => ipcRenderer.invoke('mcp:claude_status'),
  claudeInstall:   () => ipcRenderer.invoke('mcp:claude_install'),
  claudeUninstall: () => ipcRenderer.invoke('mcp:claude_uninstall'),
  // v8.3.95 — Propagate enabled MCP servers into Claude Desktop's config
  propagateServers: () => ipcRenderer.invoke('mcp:claude_propagate_servers'),
  // v8.3.100 — MCP profiles (named sets of enabled servers)
  profilesList:   () => ipcRenderer.invoke('mcp:profiles_list'),
  profilesSave:   (name, ids) => ipcRenderer.invoke('mcp:profiles_save', name, ids),
  profilesDelete: (name) => ipcRenderer.invoke('mcp:profiles_delete', name)
});

// v8.3.76-78 — Connector bridge (chip-like, unlockable later)
contextBridge.exposeInMainWorld('vikConnect', {
  chatgpt: { ask: (p) => ipcRenderer.invoke('conn:chatgpt:ask', p) },
  claude:  { ask: (p) => ipcRenderer.invoke('conn:claude:ask', p) },
  notion:  { search: (p) => ipcRenderer.invoke('conn:notion:search', p) },
  linear:  { issues: (p) => ipcRenderer.invoke('conn:linear:issues', p) },
  github:  {
    repos:  () => ipcRenderer.invoke('conn:github:repos'),
    issues: (p) => ipcRenderer.invoke('conn:github:issues', p)
  },
  vercel:  {
    projects:    () => ipcRenderer.invoke('conn:vercel:projects'),
    deployments: (p) => ipcRenderer.invoke('conn:vercel:deployments', p)
  },
  figma:   { file: (p) => ipcRenderer.invoke('conn:figma:file', p) }
});

// Brand Cards bridge — bundled with Viki plugin. Conditionally exposed.
// [PROTECTED v8.3.0 — brand cards travel with social-vik plugin]
try {
  const __pathMod = require('path');
  const bcPath = __pathMod.join(__dirname, 'app', 'plugins', 'social-vik', 'agent', 'brand-cards.js');
  const bcModule = require(bcPath);
  contextBridge.exposeInMainWorld('brandCards', bcModule.preload(ipcRenderer));
} catch (e) {
  // Viki plugin not present — expose a stub so renderer code doesn't crash, just gets empty results
  console.warn('[BrandCards] Viki plugin not present — exposing empty stub:', e.message);
  contextBridge.exposeInMainWorld('brandCards', {
    list: () => Promise.resolve([]),
    get: () => Promise.resolve(null),
    save: () => Promise.resolve(false),
    remove: () => Promise.resolve(false),
    getActive: () => Promise.resolve(''),
    setActive: () => Promise.resolve(false),
    saveCreds: () => Promise.resolve(false),
    loadCreds: () => Promise.resolve(null)
  });
}

// Social Vik — mini-agent plugin bridge
// [PROTECTED v8.1.5 — absolute path via __dirname, works inside asar]
// Packed Electron apps flatten preload.js's cwd inside the asar archive,
// which can break './app/plugins/...' relative resolution. Using absolute path
// rooted at __dirname is asar-safe.
const __path = require('path');
let __svBootStatus = { ok: false, error: null };
try {
  const bridgePath = __path.join(__dirname, 'app', 'plugins', 'social-vik', 'agent', 'claw-bridge.js');
  const svBridge = require(bridgePath);
  const api = svBridge.preload(ipcRenderer);
  contextBridge.exposeInMainWorld('socialVik', api);
  __svBootStatus = { ok: true, error: null };
} catch (e) {
  const msg = (e && (e.message || String(e))) || 'unknown require error';
  console.warn('[SocialVik] Preload bridge unavailable:', msg);
  // Plain-object stub — no Proxy (contextBridge may reject Proxies). Same shape as real API.
  const makeThrower = () => () => { throw new Error('Social Vik preload failed at boot: ' + msg); };
  const stub = {
    health: makeThrower(), status: makeThrower(), tools: makeThrower(), listTools: makeThrower(),
    crypto: { price: makeThrower(), history: makeThrower(), sentiment: makeThrower(), trend: makeThrower(), movingAvg: makeThrower(), notify: makeThrower() },
    content: { generate: makeThrower(), caption: makeThrower(), schedule: makeThrower(), prompts: makeThrower(), plan: makeThrower(), queue: makeThrower() },
    post: { twitter: makeThrower(), discord: makeThrower(), telegram: makeThrower(), youtube: makeThrower(), facebook: makeThrower(), instagram: makeThrower(), linkedin: makeThrower(), tiktok: makeThrower(), snapchat: makeThrower(), whatsapp: makeThrower(), rumble: makeThrower(), all: makeThrower(), resizeImage: makeThrower(), resizeVideo: makeThrower() },
    runPipeline: makeThrower()
  };
  try { contextBridge.exposeInMainWorld('socialVik', stub); } catch (eExpose) { console.warn('[SocialVik] stub expose failed:', eExpose.message); }
  __svBootStatus = { ok: false, error: msg };
}
try { contextBridge.exposeInMainWorld('socialVikBoot', __svBootStatus); }
catch (e) { console.warn('[SocialVik] boot-status expose failed:', e.message); }

// v8.9.45 — warroom-bridge preload — SIGNED-BY: claude-cowork | DATE: 2026-05-01
try {
  const __pathWrb = require('path');
  const _wrbPre = require(__pathWrb.join(__dirname, 'app', 'plugins', 'warroom-bridge', 'agent', 'index.js'));
  if (_wrbPre && typeof _wrbPre.preload === 'function') {
    contextBridge.exposeInMainWorld('warroomBridge', _wrbPre.preload(ipcRenderer));
  }
} catch (_e) {
  contextBridge.exposeInMainWorld('warroomBridge', {
    warroomPush: () => Promise.resolve({ error: 'unavailable' }),
    nbPost:      () => Promise.resolve({ error: 'unavailable' }),
    agentStatus: () => Promise.resolve({ ok: false, error: 'unavailable' })
  });
}

// v8.9.126 - bvc-stt-cloud preload bridge (window.bvcSttCloud.transcribe). SIGNED-BY: fzznt-c3rpe
try {
  const __pathStt = require('path');
  const _sttPre = require(__pathStt.join(__dirname, 'app', 'plugins', 'bvc-stt-cloud', 'agent', 'index.js'));
  if (_sttPre && typeof _sttPre.preload === 'function') {
    contextBridge.exposeInMainWorld('bvcSttCloud', _sttPre.preload(ipcRenderer));
  }
} catch (_sttPreErr) {
  contextBridge.exposeInMainWorld('bvcSttCloud', {
    transcribe: () => Promise.resolve({ ok: false, error: 'bvc-stt-cloud preload failed: ' + (_sttPreErr && _sttPreErr.message || 'unknown') })
  });
  console.warn('[stt-cloud] preload bridge failed:', _sttPreErr && _sttPreErr.message);
}

// v0.2.0 - bvc-cascade-tool preload bridge (window.bvcCascadeTool). SIGNED-BY: fzznt-cascade-wire-20260726
try {
  const __pathCasc = require('path');
  const _cascPre = require(__pathCasc.join(__dirname, 'app', 'plugins', 'bvc-cascade-tool', 'agent', 'index.js'));
  if (_cascPre && typeof _cascPre.preload === 'function') {
    contextBridge.exposeInMainWorld('bvcCascadeTool', _cascPre.preload(ipcRenderer));
  }
} catch (_cascPreErr) {
  contextBridge.exposeInMainWorld('bvcCascadeTool', {
    status: () => Promise.resolve({ ok: false, error: 'bvc-cascade-tool preload failed: ' + (_cascPreErr && _cascPreErr.message || 'unknown') })
  });
  console.warn('[bvc-cascade-tool] preload bridge failed:', _cascPreErr && _cascPreErr.message);
}

// v8.9.129 - bvc-stt-local preload bridge (window.bvcSttLocal.transcribe). SIGNED-BY: fzznt-cowork-20260522T1154-9b4d7e6
try {
  const __pathSttL = require('path');
  const _sttLPre = require(__pathSttL.join(__dirname, 'app', 'plugins', 'bvc-stt-local', 'agent', 'index.js'));
  if (_sttLPre && typeof _sttLPre.preload === 'function') {
    contextBridge.exposeInMainWorld('bvcSttLocal', _sttLPre.preload(ipcRenderer));
  }
} catch (_sttLPreErr) {
  contextBridge.exposeInMainWorld('bvcSttLocal', {
    transcribe: () => Promise.resolve({ ok: false, error: 'bvc-stt-local preload failed: ' + (_sttLPreErr && _sttLPreErr.message || 'unknown') })
  });
  console.warn('[stt-local] preload bridge failed:', _sttLPreErr && _sttLPreErr.message);
}


// v8.9.45 — warroom-panel preload + renderer init — SIGNED-BY: claude-cowork | DATE: 2026-05-01
// Uses eval() via readFileSync to avoid ES-module/CommonJS require() clash
try {
  const __pathWrp = require('path');
  const __fsWrp   = require('fs');
  // Expose IPC controls
  const _wrpPre = require(__pathWrp.join(__dirname, 'app', 'plugins', 'warroom-panel', 'preload.js'));
  if (_wrpPre && typeof _wrpPre.preload === 'function') {
    contextBridge.exposeInMainWorld('warroomPanel', _wrpPre.preload(ipcRenderer));
  }
  // Load UI script — it self-inits on DOMContentLoaded
  const _wrpUiPath = __pathWrp.join(__dirname, 'app', 'plugins', 'warroom-panel', 'ui', 'index.js');
  const _wrpUiCode = __fsWrp.readFileSync(_wrpUiPath, 'utf8');
  // Schedule after DOM ready (preload runs before DOM is available)
  window.addEventListener('DOMContentLoaded', function() {
    try { eval(_wrpUiCode); } catch(_ee) { console.warn('[WarroomPanel] eval err:', _ee.message); }
  });
  console.log('[WarroomPanel] queued for DOMContentLoaded');
} catch (_e) {
  contextBridge.exposeInMainWorld('warroomPanel', {
    toggleWarRoom: () => Promise.resolve(), showWarRoom: () => Promise.resolve(),
    hideWarRoom: () => Promise.resolve(), isWarRoomVisible: () => Promise.resolve({ visible: false })
  });
  console.warn('[WarroomPanel] Load failed:', _e && _e.message);
}

// v8.9.64 — cockpit-launcher preload bridge (window.vikCockpit) — SIGNED-BY: fzznt-cowork-20260509T0522-e9a09e1
// Exposes IPC handles so the Cockpit window can be toggled/launched from the BVC renderer.
try {
  contextBridge.exposeInMainWorld('vikCockpit', {
    launch: () => ipcRenderer.invoke('cockpit:launch'),
    toggle: () => ipcRenderer.invoke('cockpit:toggle'),
    status: () => ipcRenderer.invoke('cockpit:status'),
    exec:   (batPath) => ipcRenderer.invoke('cockpit:exec', { path: batPath }),
  });
} catch (_cke) {
  console.warn('[Cockpit] preload bridge failed:', _cke && _cke.message);
}

// v8.9.65 — cockpit nav button + Ctrl+Shift+C hotkey — SIGNED-BY: fzznt-cowork-20260509
// Injects a COCKPIT button into BVC's nav bar and wires the keyboard shortcut.
window.addEventListener('DOMContentLoaded', function() {
  try {
    // Nav button — same approach as warroom-panel
    if (!document.getElementById('cockpit-toggle-btn')) {
      var _cNav = document.querySelector('.nav-bar, .top-bar, nav, header, #nav, #top-bar, .toolbar, .crown-bar');
      var _cBtn = document.createElement('button');
      _cBtn.id = 'cockpit-toggle-btn';
      _cBtn.textContent = 'COCKPIT';
      _cBtn.title = 'Toggle Cockpit (Ctrl+Shift+C)';
      _cBtn.style.cssText = [
        'background:#1e2d45','color:#22d3ee','border:1px solid #22d3ee',
        'padding:4px 10px','border-radius:4px','cursor:pointer',
        'font-family:monospace','font-size:11px','font-weight:bold',
        'margin:0 6px','z-index:9999','position:relative'
      ].join(';');
      _cBtn.onclick = function() { ipcRenderer.invoke('cockpit:toggle'); };
      if (_cNav) _cNav.appendChild(_cBtn);
      else { _cBtn.style.cssText += ';position:fixed;top:8px;right:220px;z-index:10000'; document.body.appendChild(_cBtn); }
    }
    // Keyboard shortcut Ctrl+Shift+C
    document.addEventListener('keydown', function(_cEv) {
      if (_cEv.ctrlKey && _cEv.shiftKey && _cEv.code === 'KeyC') {
        _cEv.preventDefault();
        ipcRenderer.invoke('cockpit:toggle');
      }
    });
    console.log('[Cockpit] nav button + Ctrl+Shift+C wired');
  } catch (_cErr) { console.warn('[Cockpit] nav wire failed:', _cErr && _cErr.message); }
});

// v8.9.64 — fizznet-nexa-cascade explicit wiring (warroom-panel pattern) — SIGNED-BY: fzznt-cowork-20260509T0522-e9a09e1
// Generic loader skips this ID (in __genSkip). Direct readFileSync+eval guarantees
// the script runs in preload scope with ipcRenderer / document access.
try {
  const __nexaPath = require('path');
  const __nexaFs   = require('fs');
  const _nexaUiPath = __nexaPath.join(__dirname, 'app', 'plugins', 'fizznet-nexa-cascade', 'ui', 'index.js');
  if (__nexaFs.existsSync(_nexaUiPath)) {
    const _nexaUiCode = __nexaFs.readFileSync(_nexaUiPath, 'utf8');
    window.addEventListener('DOMContentLoaded', function() {
      try { eval(_nexaUiCode); } catch(_ee) { console.warn('[NexaCascade] eval err:', _ee.message); }
    });
    console.log('[NexaCascade] queued for DOMContentLoaded');
  } else {
    console.warn('[NexaCascade] ui/index.js not found at', _nexaUiPath);
  }
} catch (_ne) { console.warn('[NexaCascade] Load failed:', _ne && _ne.message); }

// v8.9.64 — vikzbitz IPC bridge (window.vikZbitz) — SIGNED-BY: fzznt-cowork-20260509T0522-e9a09e1
// Exposes chip system handlers to renderer.
try {
  contextBridge.exposeInMainWorld('vikZbitz', {
    list:          () => ipcRenderer.invoke('vikzbitz-list'),
    open:          () => ipcRenderer.invoke('vikzbitz-open'),
    registryFetch: () => ipcRenderer.invoke('vikzbitz-registry-fetch'),
    install:  (args) => ipcRenderer.invoke('vikzbitz-install', args),
    toggle:   (args) => ipcRenderer.invoke('vikzbitz-toggle', args),
    eject:    (args) => ipcRenderer.invoke('vikzbitz-eject', args),
  });
} catch (_vzbe) {
  console.warn('[VIKZBITZ] preload bridge failed:', _vzbe && _vzbe.message);
}

// v8.9.64 — vikzbitz panel explicit wiring (warroom-panel pattern) — SIGNED-BY: fzznt-cowork-20260509T0522-e9a09e1
try {
  const __vzPath = require('path');
  const __vzFs   = require('fs');
  const _vzUiPath = __vzPath.join(__dirname, 'app', 'plugins', 'vikzbitz', 'ui', 'index.js');
  if (__vzFs.existsSync(_vzUiPath)) {
    const _vzUiCode = __vzFs.readFileSync(_vzUiPath, 'utf8');
    window.addEventListener('DOMContentLoaded', function() {
      try { eval(_vzUiCode); } catch(_ee) { console.warn('[VIKZBITZ] eval err:', _ee.message); }
    });
    console.log('[VIKZBITZ] panels queued for DOMContentLoaded');
  } else {
    console.warn('[VIKZBITZ] ui/index.js not found at', _vzUiPath);
  }
} catch (_vze) { console.warn('[VIKZBITZ] Load failed:', _vze && _vze.message); }

// -----------------------------------------------------------
// v8.9.62 -- Generic plugin UI loader
// SIGNED-BY: fzznt-cowork-20260506T1911-55e5997 | DATE: 2026-05-06
//
// v8.9.77 — frameless window controls (custom title bar min/max/close)
contextBridge.exposeInMainWorld('vikWindow', {
  minimize:     () => ipcRenderer.send('win:minimize'),
  maximize:     () => ipcRenderer.send('win:maximize'),
  close:        () => ipcRenderer.send('win:close'),
  onMaximize:   (cb) => ipcRenderer.on('win:maximized',   () => cb(true)),
  onUnmaximize: (cb) => ipcRenderer.on('win:unmaximized', () => cb(false)),
});

// Reads plugins.json. For every enabled plugin whose plugin.json
// declares entry: "ui/index.js" (or has a ui/index.js file on disk),
// the script is loaded and executed on DOMContentLoaded inside an
// isolated function scope so plugin-level var declarations cannot
// collide with the host or with each other.
//
// Skips plugin IDs in __genSkip -- those are already wired manually
// elsewhere in this file. Any new plugin you drop into plugins.json
// gets picked up automatically -- no edit to preload.js needed.
// -----------------------------------------------------------
try {
  const __genPath = require('path');
  const __genFs   = require('fs');
  const __genRoot = __dirname;
  const __genReg  = __genPath.join(__genRoot, 'plugins.json');
  // Plugins already manually wired above -- skip to avoid double-load
  const __genSkip = new Set(['warroom-panel', 'fizznet-nexa-cascade', 'vikzbitz']);
  if (__genFs.existsSync(__genReg)) {
    let __genJson = null;
    try { __genJson = JSON.parse(__genFs.readFileSync(__genReg, 'utf8')); }
    catch (_pe) { console.warn('[PluginLoader] plugins.json parse fail:', _pe.message); }
    const __genList = (__genJson && __genJson.plugins) || [];
    const __genQueued = [];
    for (const __genEntry of __genList) {
      if (!__genEntry || __genEntry.enabled === false) continue;
      if (__genSkip.has(__genEntry.id)) continue;
      const __genTarget = __genEntry.target || ('app/plugins/' + __genEntry.id);
      const __genManifest = __genPath.join(__genRoot, __genTarget, 'plugin.json');
      let __genMan = null;
      if (__genFs.existsSync(__genManifest)) {
        try { __genMan = JSON.parse(__genFs.readFileSync(__genManifest, 'utf8')); }
        catch (_me) { /* fall through, treat as no manifest */ }
      }
      const __genUiPath = __genPath.join(__genRoot, __genTarget, 'ui', 'index.js');
      // Load if manifest says ui/index.js, OR if the file exists on disk regardless
      const __genWantUi = (__genMan && __genMan.entry === 'ui/index.js') || __genFs.existsSync(__genUiPath);
      if (!__genWantUi) continue;
      if (!__genFs.existsSync(__genUiPath)) {
        console.warn('[PluginLoader] manifest declares ui/index.js but file missing for', __genEntry.id);
        continue;
      }
      try {
        const __genUiCode = __genFs.readFileSync(__genUiPath, 'utf8');
        __genQueued.push({ id: __genEntry.id, code: __genUiCode });
      } catch (_re) { console.warn('[PluginLoader] read err for', __genEntry.id, ':', _re.message); }
    }
    if (__genQueued.length > 0) {
      // Each plugin gets its own function scope so top-level vars don't collide
      function __genIsolatedEval(_code) { eval(_code); }
      window.addEventListener('DOMContentLoaded', function() {
        for (const __genItem of __genQueued) {
          try { __genIsolatedEval(__genItem.code); console.log('[PluginLoader] mounted', __genItem.id); }
          catch (_ee) { console.warn('[PluginLoader] eval err for', __genItem.id, ':', _ee.message); }
        }
      });
      console.log('[PluginLoader] queued ' + __genQueued.length + ' plugin UI(s) for DOMContentLoaded');
    } else {
      console.log('[PluginLoader] no auto-loadable plugin UIs found');
    }
  } else {
    console.warn('[PluginLoader] plugins.json not found at', __genReg);
  }
} catch (_ge) { console.warn('[PluginLoader] init failed:', _ge && _ge.message); }
