#!/usr/bin/env node
// sync-tools.js — single source of truth for agent tool definitions.
//
// PROBLEM: BVC has two parallel tool registries:
//   1. app/index.html TOOLS_DEF     — Anthropic format, used by the renderer's
//                                      chat loop (Desktop Vik / GPT-4o / Claude).
//   2. main.js _BRIDGE_TOOLS         — OpenAI format, used by /bridge/ask which
//                                      powers Telegram, MVC, external bots.
//
// Every time we added a tool in TOOLS_DEF we also had to remember to add it to
// _BRIDGE_TOOLS. We forgot. v8.5.2 shipped with 96 tools in TOOLS_DEF but only
// 34 in _BRIDGE_TOOLS — so TG-Vik couldn't see anything added after Stop 2.
//
// FIX: this script makes TOOLS_DEF the single source of truth. It parses the
// array out of index.html, converts every entry to OpenAI format, and overwrites
// the corresponding block in main.js between marker comments.
//
// Usage:   node scripts/sync-tools.js
// Hook:    runs automatically in predist via package.json script (recommended).
//
// Future: this file's sibling (sync-executors.js) can cross-check the generated
// names against oauth-tools.js TOOLS registry and warn on any declared tool
// without an executor.

'use strict';
const fs = require('fs');
const path = require('path');

const ROOT       = path.resolve(__dirname, '..');
const INDEX_HTML = path.join(ROOT, 'app', 'index.html');
const MAIN_JS    = path.join(ROOT, 'main.js');
const OAUTH_JS   = path.join(ROOT, 'app', 'plugins', 'oauth-tools.js');

const MARK_TOOLS_DEF_START = '// SYNC_TOOLS_DEF_START';
const MARK_TOOLS_DEF_END   = '// SYNC_TOOLS_DEF_END';
const MARK_BRIDGE_START    = '// SYNC_BRIDGE_TOOLS_START';
const MARK_BRIDGE_END      = '// SYNC_BRIDGE_TOOLS_END';

function die(msg) { console.error('[sync-tools] ERROR:', msg); process.exit(1); }

// ───────────────────────── parse TOOLS_DEF ─────────────────────────

function extractToolsDef(html) {
  // Prefer marker-bounded region (clean, explicit). Fall back to brace-walk from
  // `const TOOLS_DEF=[` if markers aren't in place yet (first run scenario).
  const sIdx = html.indexOf(MARK_TOOLS_DEF_START);
  const eIdx = html.indexOf(MARK_TOOLS_DEF_END);
  if (sIdx >= 0 && eIdx > sIdx) {
    const inner = html.slice(sIdx + MARK_TOOLS_DEF_START.length, eIdx);
    // The inner is supposed to be a `const TOOLS_DEF = [ ... ];` declaration.
    // Match from the first `[` to the matching `]`.
    const openBracket = inner.indexOf('[');
    if (openBracket < 0) die('no [ inside TOOLS_DEF markers');
    let depth = 0, end = -1, inString = null;
    for (let i = openBracket; i < inner.length; i++) {
      const c = inner[i];
      if (inString) {
        if (c === '\\') { i++; continue; }
        if (c === inString) inString = null;
        continue;
      }
      if (c === '"' || c === "'" || c === '`') { inString = c; continue; }
      if (c === '[') depth++;
      else if (c === ']') { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    if (end < 0) die('unbalanced [] inside TOOLS_DEF markers');
    return inner.slice(openBracket, end);
  }
  // Fallback: find `const TOOLS_DEF=[...];` without markers
  const anchor = html.indexOf('const TOOLS_DEF=[');
  if (anchor < 0) die('TOOLS_DEF not found and no markers — add // SYNC_TOOLS_DEF_START/END around the declaration in index.html');
  const openBracket = html.indexOf('[', anchor);
  let depth = 0, end = -1, inString = null;
  for (let i = openBracket; i < html.length; i++) {
    const c = html[i];
    if (inString) {
      if (c === '\\') { i++; continue; }
      if (c === inString) inString = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { inString = c; continue; }
    if (c === '[') depth++;
    else if (c === ']') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  if (end < 0) die('unbalanced [] in TOOLS_DEF');
  return html.slice(openBracket, end);
}

function parseToolsDefLiteral(literal) {
  // Evaluate the array literal in a sandboxed-ish way. We trust the source
  // (our own repo) so `new Function` is acceptable here. No user input.
  try {
    return (new Function('return ' + literal))();
  } catch (e) {
    die('TOOLS_DEF parse failed: ' + e.message);
  }
}

// ───────────────────────── convert Anthropic → OpenAI ─────────────────────────

// v8.8.9 -- compact mode: trim description to first sentence (cap 140 chars) to
// shrink _BRIDGE_TOOLS payload (~60% off description bytes, cuts per-round input
// tokens meaningfully). Off by default -- pass `--compact` to sync-tools.js.
function compactDescription(d) {
  const s = String(d || '').trim();
  if (s.length === 0) return '';
  // First sentence terminator: ". " / "! " / "? ".
  const m = s.match(/^([^.!?]+[.!?])(\s|$)/);
  const first = m ? m[1] : s;
  return first.length <= 140 ? first : first.slice(0, 137).trim() + '...';
}

function toOpenAI(t, opts) {
  const params = t.input_schema || { type: 'object', properties: {} };
  const desc = t.description || '';
  return {
    type: 'function',
    function: {
      name: t.name,
      description: (opts && opts.compact) ? compactDescription(desc) : desc,
      parameters: params
    }
  };
}

function formatEntries(openAiTools) {
  // Pretty-print with 4-space indent matching the surrounding main.js style.
  return openAiTools.map(e => {
    return '  ' + JSON.stringify(e, null, 2).split('\n').join('\n  ');
  }).join(',\n');
}

// ───────────────────────── inject into main.js ─────────────────────────

function inject(mainJs, block) {
  const sIdx = mainJs.indexOf(MARK_BRIDGE_START);
  const eIdx = mainJs.indexOf(MARK_BRIDGE_END);
  if (sIdx < 0 || eIdx < 0) {
    die('main.js missing markers. Add "' + MARK_BRIDGE_START + '" and "' + MARK_BRIDGE_END + '" around the _BRIDGE_TOOLS entries (inside the array literal).');
  }
  const before = mainJs.slice(0, sIdx + MARK_BRIDGE_START.length);
  const after  = mainJs.slice(eIdx);
  return before + '\n' + block + '\n  ' + after;
}

// ───────────────────────── executor coverage check ─────────────────────────

function checkExecutors(names) {
  // v8.9.34 — scan all 3 dispatch paths, not just oauth-tools.js:
  //   (1) oauth-tools.js TOOLS registry — for shared/agent tools
  //   (2) main.js plugin dispatch routing (intel_*, budget_*, ...)
  //   (3) app/index.html renderer switch — most agent-loop tools live here
  let oauthSrc = '', mainSrc = '', htmlSrc = '';
  try { oauthSrc = fs.readFileSync(OAUTH_JS, 'utf8'); } catch (_) {}
  try { mainSrc  = fs.readFileSync(MAIN_JS,  'utf8'); } catch (_) {}
  try { htmlSrc  = fs.readFileSync(INDEX_HTML, 'utf8'); } catch (_) {}
  const missing = [];
  for (const n of names) {
    const inOauth =
      new RegExp('async\\s+function\\s+' + n + '\\b').test(oauthSrc) ||
      new RegExp('^\\s*' + n + '\\s*[,}]', 'm').test(oauthSrc);
    const inMain =
      new RegExp("case\\s+['\"]" + n + "['\"]").test(mainSrc) ||
      new RegExp("name\\s*===?\\s*['\"]" + n + "['\"]").test(mainSrc) ||
      (function() {
        // plugin prefix dispatch: e.g. main.js routes intel_* -> intelPubMod.dispatchToolCall
        // Accepts EITHER `name.startsWith('intel_'` OR `name.indexOf('intel_') === 0`
        const prefix = n.split('_')[0];
        const startsRe  = new RegExp("name\\.startsWith\\(['\"]" + prefix + "_");
        const indexRe   = new RegExp("name\\.indexOf\\(['\"]" + prefix + "_['\"]\\)\\s*===?\\s*0");
        return startsRe.test(mainSrc) || indexRe.test(mainSrc);
      })();
    const inHtml = new RegExp("case\\s+['\"]" + n + "['\"]").test(htmlSrc);
    if (!inOauth && !inMain && !inHtml) missing.push(n);
  }
  return missing;
}

// ───────────────────────── main ─────────────────────────

function main() {
  const argv = process.argv.slice(2);
  const compact = argv.includes('--compact');
  const html = fs.readFileSync(INDEX_HTML, 'utf8');
  const literal = extractToolsDef(html);
  const tools = parseToolsDefLiteral(literal);
  if (!Array.isArray(tools)) die('TOOLS_DEF is not an array');

  const fullBytes = tools.map(t => toOpenAI(t, { compact: false })).reduce((n, o) => n + JSON.stringify(o).length, 0);
  const compBytes = tools.map(t => toOpenAI(t, { compact: true  })).reduce((n, o) => n + JSON.stringify(o).length, 0);

  const openAi = tools.map(t => toOpenAI(t, { compact }));
  const block = formatEntries(openAi);

  const mainJs = fs.readFileSync(MAIN_JS, 'utf8');
  const updated = inject(mainJs, block);
  fs.writeFileSync(MAIN_JS, updated, 'utf8');

  const names = tools.map(t => t.name);
  const missing = checkExecutors(names);

  console.log('[sync-tools] ' + (compact ? 'COMPACT' : 'FULL') + ' mode -- synced ' + tools.length + ' tool definitions TOOLS_DEF -> _BRIDGE_TOOLS');
  console.log('[sync-tools] payload bytes: full=' + fullBytes + ', compact=' + compBytes + ', savings=' + (fullBytes - compBytes) + ' (' + Math.round(100 * (fullBytes - compBytes) / fullBytes) + '%)');
  console.log('[sync-tools] ~tokens     : full=' + Math.round(fullBytes/4) + ', compact=' + Math.round(compBytes/4));
  if (missing.length) {
    console.log('[sync-tools] WARN ' + missing.length + ' tools have no executor in oauth-tools.js TOOLS registry:');
    missing.forEach(n => console.log('    - ' + n));
    console.log('  (these will declare but not execute from the /bridge/ask path)');
  } else {
    console.log('[sync-tools] OK all tool names have a matching executor.');
  }
}

if (require.main === module) main();
module.exports = { extractToolsDef, parseToolsDefLiteral, toOpenAI };
