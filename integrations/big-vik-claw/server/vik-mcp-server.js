#!/usr/bin/env node
// vik-mcp-server.js — Big Vik Claw as an MCP (Model Context Protocol) server.
//
// Runs as a stdio-based JSON-RPC server. Claude Desktop / ChatGPT Desktop / Cursor / Zed
// spawn this process and exchange messages over stdin/stdout. This server acts as a
// translator: MCP protocol in → HTTP POST to Big Vik Claw's /bridge/tool endpoint → result back.
//
// v1.1.0 additions:
//   - Health polling (5s) — detects BVC online/offline transitions.
//   - notifications/tools/list_changed — client re-fetches when BVC comes online.
//   - X-Vik-Token header — reads app2app.json, auto-sends bridge auth token.
//   - Cached tool catalog — reused across tools/list calls until BVC bounces.
//
// Requires Big Vik Claw to be running locally on port 8477. If offline, the server
// returns a single `bigvik_offline` sentinel tool and silently self-recovers as soon
// as the app starts.
//
// No npm dependencies. Pure Node built-ins.
//
// SETUP (local dev):
//   {
//     "mcpServers": {
//       "vik": {
//         "command": "node",
//       }
//     }
//   }
//
// SETUP (published npm):
//   { "vik": { "command": "npx", "args": ["-y", "@fizznetwork/vik-mcp-server"] } }

'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const BIGVIK_HOST = '127.0.0.1';
const BIGVIK_PORT = 8477;
const LOG_FILE = path.join(process.env.APPDATA || process.env.USERPROFILE || '.', 'BigVik', 'vault', 'vik-mcp-server.log');
const APP2APP_PATH = path.join(process.env.APPDATA || process.env.USERPROFILE || '.', 'BigVik', 'vault', 'app2app.json');
const SERVER_NAME = 'vik';
const SERVER_VERSION = '1.1.0';
const PROTOCOL_VERSION = '2024-11-05';
const HEALTH_POLL_MS = 5000;

// ── tiny logger to file (stderr is reserved for MCP-level errors) ─────
function log(level, msg) {
  try {
    const line = `[${new Date().toISOString()}] [${level}] ${msg}\n`;
    if (!fs.existsSync(path.dirname(LOG_FILE))) fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, line);
  } catch (_) {}
}

// ── read bridge auth token if app2app.json has one ────────────────────
function getBridgeToken() {
  try {
    if (!fs.existsSync(APP2APP_PATH)) return '';
    const raw = fs.readFileSync(APP2APP_PATH, 'utf8');
    const obj = JSON.parse(raw);
    return (obj && typeof obj.bridgeToken === 'string') ? obj.bridgeToken : '';
  } catch (_) { return ''; }
}

// ── HTTP helper to BigVik Claw ─────────────────────────────────────────
function bigvikHttp(method, pathStr, body, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const bodyStr = body ? JSON.stringify(body) : null;
    const headers = body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) } : {};
    const token = getBridgeToken();
    if (token) headers['X-Vik-Token'] = token;
    const reqOpts = {
      method, hostname: BIGVIK_HOST, port: BIGVIK_PORT, path: pathStr,
      headers,
      timeout: opts.timeout || 60000
    };
    const req = http.request(reqOpts, (res) => {
      let buf = '';
      res.on('data', (c) => buf += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(buf) }); }
        catch (_) { resolve({ status: res.statusCode, body: buf }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { try { req.destroy(); } catch(_){} reject(new Error('BigVik Claw timeout — is the app running?')); });
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

// ── tool catalog state ────────────────────────────────────────────────
let _toolsCache = null;      // last known good catalog
let _bvcOnline = false;       // last health state
let _healthTimer = null;

async function fetchTools() {
  const r = await bigvikHttp('GET', '/bridge/tools', null, { timeout: 8000 });
  if (r.status !== 200 || !r.body || !r.body.ok) throw new Error('bridge/tools returned ' + r.status);
  const tools = (r.body.tools || []).map((fn) => ({
    name: fn.name,
    description: fn.description || '',
    inputSchema: fn.parameters || { type: 'object', properties: {} }
  }));
  return tools;
}

function offlineSentinel() {
  return [{
    name: 'bigvik_offline',
    description: 'Big Vik Claw is not running on localhost:8477. Start the app to use Vik tools. The server will auto-detect when it comes back online.',
    inputSchema: { type: 'object', properties: {} }
  }];
}

// periodic health check — emits tools/list_changed on offline→online transition
async function pollHealth() {
  let online = false;
  try {
    const r = await bigvikHttp('GET', '/bridge/health', null, { timeout: 3000 });
    online = (r.status === 200 && r.body && r.body.ok === true);
  } catch (_) { online = false; }

  if (online !== _bvcOnline) {
    log('info', 'health transition: ' + _bvcOnline + ' → ' + online);
    _bvcOnline = online;
    if (online) {
      // refresh catalog + notify client
      try {
        _toolsCache = await fetchTools();
        log('info', 'refreshed catalog: ' + _toolsCache.length + ' tools');
      } catch (e) {
        log('warn', 'post-online refresh failed: ' + e.message);
        _toolsCache = null;
      }
      // fire MCP notification — client will re-call tools/list
      try {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\n');
        log('info', 'sent tools/list_changed');
      } catch (e) { log('warn', 'notify write failed: ' + e.message); }
    } else {
      _toolsCache = null;
      // notify offline transition too — Cowork re-fetches, gets sentinel
      try {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\n');
      } catch (_) {}
    }
  }
}

function startHealthLoop() {
  if (_healthTimer) return;
  // initial check immediately
  pollHealth().catch(() => {});
  _healthTimer = setInterval(() => { pollHealth().catch(() => {}); }, HEALTH_POLL_MS);
}

// ── MCP protocol handlers ─────────────────────────────────────────────
async function handleInitialize(params) {
  log('info', 'initialize received — client=' + ((params && params.clientInfo && params.clientInfo.name) || 'unknown'));
  return {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: { tools: { listChanged: true } },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }
  };
}

async function handleToolsList() {
  // fast path — cached
  if (_toolsCache && _bvcOnline) {
    log('info', 'tools/list (cached) → ' + _toolsCache.length + ' tools');
    return { tools: _toolsCache };
  }
  // fetch fresh
  try {
    const tools = await fetchTools();
    _toolsCache = tools;
    _bvcOnline = true;
    log('info', 'tools/list (fresh) → ' + tools.length + ' tools');
    return { tools };
  } catch (e) {
    _bvcOnline = false;
    log('err', 'tools/list failed: ' + e.message);
    return { tools: offlineSentinel() };
  }
}

async function handleToolsCall(params) {
  const name = params && params.name;
  const args = (params && params.arguments) || {};
  log('msg', 'tools/call → ' + name);
  if (name === 'bigvik_offline') {
    return { content: [{ type: 'text', text: 'Big Vik Claw is offline. Start the app — the tool catalog will refresh automatically.' }], isError: true };
  }
  try {
    const r = await bigvikHttp('POST', '/bridge/tool', { name, args });
    if (r.status !== 200) {
      return { content: [{ type: 'text', text: 'BigVik Claw returned ' + r.status + ': ' + JSON.stringify(r.body).slice(0, 200) }], isError: true };
    }
    if (!r.body.ok) {
      return { content: [{ type: 'text', text: 'Tool failed: ' + (r.body.error || 'unknown') }], isError: true };
    }
    return { content: [{ type: 'text', text: String(r.body.result || '') }] };
  } catch (e) {
    log('err', 'tools/call ' + name + ' failed: ' + e.message);
    return { content: [{ type: 'text', text: 'BigVik Claw offline — is the app running? Error: ' + e.message }], isError: true };
  }
}

// ── JSON-RPC dispatcher ───────────────────────────────────────────────
async function dispatch(msg) {
  const id = msg.id;
  const method = msg.method;
  const params = msg.params || {};
  try {
    let result;
    if (method === 'initialize') result = await handleInitialize(params);
    else if (method === 'tools/list') result = await handleToolsList();
    else if (method === 'tools/call') result = await handleToolsCall(params);
    else if (method === 'notifications/initialized' || method === 'initialized') {
      log('info', 'client initialized — starting health loop');
      startHealthLoop();
      return null;
    }
    else if (method === 'ping') result = {};
    else {
      return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } };
    }
    if (id === undefined) return null;
    return { jsonrpc: '2.0', id, result };
  } catch (e) {
    log('err', 'dispatch ' + method + ' error: ' + e.message);
    if (id === undefined) return null;
    return { jsonrpc: '2.0', id, error: { code: -32603, message: e.message } };
  }
}

// ── CLI flags ─────────────────────────────────────────────────────────
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  process.stdout.write(`vik-mcp-server v${SERVER_VERSION} — MCP server for Big Vik Claw

Usage:
  vik-mcp-server                 # run as MCP server over stdio
  vik-mcp-server --help          # this help
  vik-mcp-server --version       # print version
  vik-mcp-server --smoke         # handshake + tools/list smoke test (exits)

Requires Big Vik Claw to be running locally on port 8477.
`);
  process.exit(0);
}
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  process.stdout.write(SERVER_VERSION + '\n');
  process.exit(0);
}
if (process.argv.includes('--smoke')) {
  (async () => {
    try {
      process.stdout.write('[smoke] health check...\n');
      const h = await bigvikHttp('GET', '/bridge/health', null, { timeout: 3000 });
      process.stdout.write('[smoke] health: ' + JSON.stringify(h.body) + '\n');
      process.stdout.write('[smoke] fetching tools...\n');
      const tools = await fetchTools();
      process.stdout.write('[smoke] tools/list returned ' + tools.length + ' tools:\n');
      tools.forEach(t => process.stdout.write('  - ' + t.name + '\n'));
      process.stdout.write('[smoke] OK\n');
      process.exit(0);
    } catch (e) {
      process.stdout.write('[smoke] FAILED: ' + e.message + '\n');
      process.exit(1);
    }
  })();
  return;
}

// ── stdio transport — line-delimited JSON ─────────────────────────────
let _buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  _buf += chunk;
  let idx;
  while ((idx = _buf.indexOf('\n')) >= 0) {
    const line = _buf.slice(0, idx).trim();
    _buf = _buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); }
    catch (e) { log('warn', 'bad json: ' + line.slice(0, 100)); continue; }
    dispatch(msg).then((resp) => {
      if (resp) process.stdout.write(JSON.stringify(resp) + '\n');
    }).catch((err) => {
      log('err', 'dispatch threw: ' + err.message);
    });
  }
});
process.stdin.on('end', () => { log('info', 'stdin closed, exiting'); process.exit(0); });
process.on('SIGTERM', () => { log('info', 'SIGTERM, exiting'); process.exit(0); });

log('info', 'vik-mcp-server v' + SERVER_VERSION + ' started (pid=' + process.pid + ')');
