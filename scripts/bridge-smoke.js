#!/usr/bin/env node
// bridge-smoke.js -- continuous smoke-test probe for BVC's bridge endpoints.
//
// Hammers /bridge/tool and (optionally) /bridge/ask with known prompts, logs
// every round as JSONL in v3-ipc/diagnostics/bridge-smoke.jsonl so Claude (in
// cowork) can read it from the mounted v3-ipc folder and diagnose without
// asking Jacob to paste anything.
//
// When status flips to GREEN, posts a confirmation message to the cowork
// Telegram group via the BigVikBot token (read from vik-tg-bridge-claude.json).
//
// Usage:
//   node scripts/bridge-smoke.js                          # single pass
//   node scripts/bridge-smoke.js --loop 60                # every 60s forever
//   node scripts/bridge-smoke.js --loop 60 --ask          # include /bridge/ask
//   node scripts/bridge-smoke.js --loop 60 --ask --notify # ping cowork on green
//   node scripts/bridge-smoke.js --until-green --notify   # loop until green, then exit
//
// Defaults chosen to stay well under Anthropic's 50K tokens/min limit.

'use strict';
const fs   = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const ROOT = path.resolve(__dirname, '..');
const DIAG_DIR = path.join(ROOT, 'diagnostics');
const LOG_PATH = path.join(DIAG_DIR, 'bridge-smoke.jsonl');
const SUMMARY_PATH = path.join(DIAG_DIR, 'bridge-smoke.status.json');

const APPDATA = process.env.APPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Roaming');
const COWORK_CFG = path.join(APPDATA, 'BigVik', 'vault', 'vik-tg-bridge-claude.json');
const COWORK_GROUP_ID = -5172572981; // "Claude cowork!" group

const args = process.argv.slice(2);
const loopIdx = args.indexOf('--loop');
const loopEverySec = loopIdx >= 0 ? Number(args[loopIdx + 1]) : 0;
const includeAsk   = args.includes('--ask');
const notifyCowork = args.includes('--notify');
const untilGreen   = args.includes('--until-green');
const onceMode     = args.includes('--once') || (loopEverySec === 0 && !untilGreen);

// ------- helpers -------

function httpPost(urlPath, body, timeoutMs) {
  return new Promise((resolve) => {
    const payload = JSON.stringify(body || {});
    const req = http.request({
      method: 'POST', hostname: 'localhost', port: 8477, path: urlPath,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      timeout: timeoutMs || 60000
    }, (res) => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(buf); } catch (_) { parsed = null; }
        resolve({ status: res.statusCode, raw: buf, json: parsed });
      });
    });
    req.on('error', (e) => resolve({ status: 0, raw: '', json: null, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, raw: '', json: null, error: 'timeout ' + (timeoutMs||60000) + 'ms' }); });
    req.write(payload);
    req.end();
  });
}

function httpGet(urlPath, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.request({
      method: 'GET', hostname: 'localhost', port: 8477, path: urlPath, timeout: timeoutMs || 10000
    }, (res) => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(buf); } catch (_) { parsed = null; }
        resolve({ status: res.statusCode, raw: buf, json: parsed });
      });
    });
    req.on('error', (e) => resolve({ status: 0, raw: '', json: null, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, raw: '', json: null, error: 'timeout' }); });
    req.end();
  });
}

function telegramSend(token, chatId, text) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ chat_id: chatId, text: text });
    const req = https.request({
      method: 'POST', hostname: 'api.telegram.org', port: 443,
      path: '/bot' + token + '/sendMessage',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      timeout: 15000
    }, (res) => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => resolve({ status: res.statusCode, body: buf }));
    });
    req.on('error', (e) => resolve({ status: 0, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, error: 'timeout' }); });
    req.write(body);
    req.end();
  });
}

function loadCoworkToken() {
  try {
    if (!fs.existsSync(COWORK_CFG)) return null;
    const cfg = JSON.parse(fs.readFileSync(COWORK_CFG, 'utf8'));
    return cfg.bot_token || null;
  } catch (_) { return null; }
}

function logLine(obj) {
  if (!fs.existsSync(DIAG_DIR)) fs.mkdirSync(DIAG_DIR, { recursive: true });
  const line = JSON.stringify(Object.assign({ ts: new Date().toISOString() }, obj));
  fs.appendFileSync(LOG_PATH, line + '\n');
  console.log(line);
}

function writeStatus(summary) {
  try {
    if (!fs.existsSync(DIAG_DIR)) fs.mkdirSync(DIAG_DIR, { recursive: true });
    fs.writeFileSync(SUMMARY_PATH, JSON.stringify(summary, null, 2));
  } catch (_) {}
}

// ------- test cases -------

// /bridge/tool -- direct single-tool invocations (bypass LLM; pure executor test)
const DIRECT_TOOL_CASES = [
  { name: 'get_current_datetime', args: {}, must_include: null },
  { name: 'lbuddy_list', args: {}, must_include: 'WINDOWS' }, // expects "RUNNING WINDOWS (N):" header
  { name: 'bus_stats', args: {}, must_include: null },
];

// /bridge/ask -- full LLM round-trip. Each prompt designed to force a tool call.
// reply_signature: regex that must match the reply body when the tool fires correctly.
// Used as a fallback proof-of-execution when the response doesn't populate tool_calls[].
const ASK_CASES = [
  { label: 'force-datetime',      message: 'Call get_current_datetime and return ONLY the raw tool output. No commentary.',
    chat_id: 6986798836, reply_signature: /\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December|\d{4}|GMT|UTC|BST)\b/i },
  { label: 'force-lbuddy_list',   message: 'Call lbuddy_list now. Return ONLY the raw tool output. No commentary.',
    chat_id: 6986798836, reply_signature: /hwnd=\d+/ },
];

// ------- pass runner -------

async function runPass(passId) {
  const t0 = Date.now();
  const pass = { passId, kinds: {} };

  // 1. Health
  const h = await httpGet('/bridge/health');
  const healthOk = !!(h.json && h.json.ok);
  logLine({ pass: passId, kind: 'health', ok: healthOk, version: h.json && h.json.version, backend_ready: h.json && h.json.backend_ready, status: h.status, error: h.error });
  pass.health = { ok: healthOk, version: h.json && h.json.version, backend_ready: h.json && h.json.backend_ready };
  if (!healthOk) {
    pass.overall = 'RED';
    pass.reason = 'health endpoint down';
    return pass;
  }

  // 2. Direct-tool tests (bypass LLM; cheap)
  pass.tools = [];
  pass.latencies_ms = []; // v8.8.11 -- for p50/p95/max
  for (const tc of DIRECT_TOOL_CASES) {
    const t = Date.now();
    const r = await httpPost('/bridge/tool', { name: tc.name, args: tc.args }, 20000);
    const body = r.json && r.json.result != null ? String(r.json.result) : r.raw;
    // v8.8.11 -- treat "Unknown tool:" replies as FAIL even though HTTP was 200
    const unknownTool = /^Unknown tool:/.test(body);
    const tok = !!(r.json && r.json.ok) && body.length > 0 && !unknownTool
                && (!tc.must_include || body.includes(tc.must_include));
    const ms = Date.now() - t;
    pass.latencies_ms.push(ms);
    const entry = {
      pass: passId, kind: 'tool', name: tc.name,
      http_status: r.status, ok: tok,
      unknown_tool: unknownTool,
      result_head: body.slice(0, 300), result_len: body.length,
      error: r.error || (r.json && r.json.error) || null,
      ms: ms
    };
    logLine(entry);
    pass.tools.push({ name: tc.name, ok: tok, len: body.length, ms: ms, unknown_tool: unknownTool });
  }

  const toolsOk = pass.tools.every(t => t.ok);

  // 3. /bridge/ask -- only if --ask flag given. Costs tokens; be gentle.
  pass.ask = [];
  if (includeAsk) {
    for (const ac of ASK_CASES) {
      const t = Date.now();
      // BVC expects `history`, not `chat_history`. Send both for compatibility.
      const r = await httpPost('/bridge/ask', { message: ac.message, chat_id: ac.chat_id, history: [], chat_history: [] }, 60000);
      const reply = r.json && r.json.reply != null ? String(r.json.reply) : '';
      const toolCalls    = (r.json && Array.isArray(r.json.tool_calls)) ? r.json.tool_calls : [];
      const toolsUsed    = (r.json && Array.isArray(r.json.tools_used)) ? r.json.tools_used : [];
      // Proof-of-firing priority:
      //   1) tool_calls[] contains an entry whose name appears in the label          (OpenAI path + v8.8.7+ Claude path)
      //   2) tools_used[] contains a matching name                                    (pre-v8.8.7 Claude path)
      //   3) reply text matches ac.reply_signature regex                              (tool output landed in reply directly)
      const firedByLog  = toolCalls.some(tc => ac.label.includes(tc.name))
                        || toolsUsed.some(n => ac.label.includes(n));
      const firedByText = ac.reply_signature && ac.reply_signature.test(reply);
      const fired = firedByLog || !!firedByText;
      const askOk = !!(r.json && r.json.ok) && reply.length > 0 && fired;
      logLine({
        pass: passId, kind: 'ask', label: ac.label,
        http_status: r.status, ok: askOk,
        reply_head: reply.slice(0, 500), reply_len: reply.length,
        tool_calls: toolCalls.map(tc => ({ name: tc.name, args: tc.args, result_head: String(tc.result || '').slice(0, 200) })),
        tools_used: toolsUsed,
        fired_by_log: firedByLog,
        fired_by_text: !!firedByText,
        error: r.error || (r.json && r.json.error) || null,
        ms: Date.now() - t
      });
      pass.ask.push({ label: ac.label, ok: askOk, reply_len: reply.length, tool_count: toolCalls.length, tools_used: toolsUsed, fired_by_log: firedByLog, fired_by_text: !!firedByText, ms: Date.now() - t });
      pass.latencies_ms.push(Date.now() - t);
    }
  }

  const askOk = !includeAsk || pass.ask.every(a => a.ok);

  // v8.8.11 -- latency percentiles across all direct-tool + ask calls this pass
  const lat = (pass.latencies_ms || []).slice().sort((a, b) => a - b);
  function pct(arr, p) { if (!arr.length) return 0; const i = Math.min(arr.length - 1, Math.floor(arr.length * p)); return arr[i]; }
  pass.latency = { p50: pct(lat, 0.5), p95: pct(lat, 0.95), max: lat.length ? lat[lat.length - 1] : 0, n: lat.length };

  const LATENCY_P95_MS = 20000; // over this -> RED
  const latencyOk = pass.latency.p95 <= LATENCY_P95_MS;

  pass.overall = (healthOk && toolsOk && askOk && latencyOk) ? 'GREEN' : 'RED';
  pass.reason  = pass.overall === 'GREEN' ? null : (
    !toolsOk ? 'direct-tool test(s) failed: ' + pass.tools.filter(t => !t.ok).map(t => t.name).join(',')
    : !askOk ? 'ask test(s) failed: ' + pass.ask.filter(a => !a.ok).map(a => a.label).join(',')
    : !latencyOk ? 'p95 latency ' + pass.latency.p95 + 'ms exceeds ' + LATENCY_P95_MS + 'ms'
    : 'unknown'
  );
  pass.total_ms = Date.now() - t0;
  logLine({ pass: passId, kind: 'done', overall: pass.overall, reason: pass.reason, total_ms: pass.total_ms, latency: pass.latency });
  return pass;
}

// ------- main loop with state tracking -------

let lastOverall = null;

async function maybeNotify(pass) {
  if (!notifyCowork) return;
  // Only notify on state transition to GREEN (first time green after a RED or from cold start)
  if (pass.overall !== 'GREEN') return;
  if (lastOverall === 'GREEN') return; // already notified, don't spam

  const token = loadCoworkToken();
  if (!token) {
    logLine({ kind: 'notify_skipped', reason: 'no cowork bot_token found at ' + COWORK_CFG });
    return;
  }
  const lines = [
    'BVC BRIDGE SMOKE -- GREEN (' + new Date().toISOString() + ')',
    'version ' + (pass.health && pass.health.version),
    'direct tools: ' + pass.tools.map(t => (t.ok ? 'OK' : 'FAIL') + ':' + t.name).join(', '),
  ];
  if (includeAsk) {
    lines.push('ask tests: ' + pass.ask.map(a => (a.ok ? 'OK' : 'FAIL') + ':' + a.label + '(toolCalls=' + a.tool_count + ')').join(', '));
  }
  lines.push('pass ' + pass.passId + ' in ' + pass.total_ms + 'ms');
  const text = lines.join('\n');
  const r = await telegramSend(token, COWORK_GROUP_ID, text);
  logLine({ kind: 'notified_cowork', status: r.status, body_head: (r.body || '').slice(0, 200), error: r.error });
}

async function main() {
  console.log('[bridge-smoke] log      :', LOG_PATH);
  console.log('[bridge-smoke] summary  :', SUMMARY_PATH);
  console.log('[bridge-smoke] base     : http://localhost:8477');
  console.log('[bridge-smoke] include_ask:', includeAsk, ' loop_every:', loopEverySec || 'off', ' notify:', notifyCowork, ' until_green:', untilGreen);
  logLine({ kind: 'start', pid: process.pid, include_ask: includeAsk, loop_every_sec: loopEverySec, notify: notifyCowork, until_green: untilGreen });

  let passCount = 0;
  do {
    passCount++;
    const passId = passCount + '-' + Math.random().toString(36).slice(2, 6);
    let pass;
    try { pass = await runPass(passId); }
    catch (e) {
      logLine({ pass: passId, kind: 'pass_error', error: e && (e.stack || e.message || String(e)) });
      pass = { passId, overall: 'RED', reason: 'exception: ' + (e && e.message) };
    }

    // v8.8.11 -- observe bridge pid-file + duplicate-bridge warning (best effort)
    let bridgeObs = null;
    try {
      const pidPath = path.join(APPDATA, 'BigVik', 'vault', 'vik-tg-bridge.pid');
      let knownPid = null, knownAlive = false;
      if (fs.existsSync(pidPath)) {
        knownPid = parseInt(String(fs.readFileSync(pidPath, 'utf8')).trim(), 10) || null;
        if (knownPid) {
          try { process.kill(knownPid, 0); knownAlive = true; } catch (_) { knownAlive = false; }
        }
      }
      bridgeObs = { pid_file: pidPath, known_pid: knownPid, known_alive: knownAlive };
      // Best-effort duplicate check via tasklist (Windows). Silent on non-Windows.
      if (process.platform === 'win32') {
        try {
          const { execSync } = require('child_process');
          const out = execSync('tasklist /FI "IMAGENAME eq node.exe" /FO CSV /NH', { timeout: 5000 }).toString();
          const nodeCount = out.split('\n').filter(l => l.includes('node.exe')).length;
          bridgeObs.node_proc_count = nodeCount;
        } catch (_eTask) { /* ignore */ }
      }
    } catch (_eObs) {}

    writeStatus({
      ts: new Date().toISOString(),
      pass_id: passId,
      pass_count: passCount,
      overall: pass.overall,
      reason: pass.reason,
      version: pass.health && pass.health.version,
      tools: pass.tools,
      ask: pass.ask,
      latency: pass.latency,
      bridge_obs: bridgeObs,
      total_ms: pass.total_ms
    });

    await maybeNotify(pass);

    if (untilGreen && pass.overall === 'GREEN') {
      logLine({ kind: 'exit', reason: 'until-green reached' });
      break;
    }

    lastOverall = pass.overall;

    if (onceMode && !untilGreen) break;
    if (loopEverySec > 0) {
      await new Promise(r => setTimeout(r, loopEverySec * 1000));
    } else {
      break;
    }
  } while (true);
}

main().catch(e => {
  logLine({ kind: 'fatal', error: e && (e.stack || e.message || String(e)) });
  process.exit(1);
});
