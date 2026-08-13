# script-book — agent safe-edit toolkit

**Status:** production-ready. 15/15 test_harness.py pass.
**Location:** `v3-ipc/scripts/agent/`
**Eventual home:** standalone plugin at `C:\Users\Jacob\Desktop\script-book\`, published through **VIKS BITS** (external plugin marketplace). For now it lives in-repo until the standalone folder is created.

---

## Why this exists

Big Vik Claw's tooling has repeatedly hit the same set of gotchas:

- **Edit/Write tool truncates** `main.js` mid-file (documented in `BUILD-PLAYBOOK.md §7`). We hit this 12+ times in one session.
- **Bash heredocs mangle `!=`** to `\!=` via history expansion. Every `python3 -c` or `bash <<EOF` with a `!=` check gets corrupted silently.
- **Stuck `.git/*.lock`** files on Windows-mounted FS can't be `rm`-ed from the Linux sandbox. Git operations stall.
- **Silent syntax breaks** — an edit that looks clean to the Edit tool but leaves an unclosed function doesn't crash until runtime.

Every one of these is an agent-workflow problem, not a BVC problem. This toolkit solves them as a layer below whatever sprint you're working on.

---

## When to use what

| Situation | Use this | Why |
|---|---|---|
| Editing `main.js` at all | `toolbox.py safe_edit` | Python-based write bypasses the truncation bug; auto-rollback if `node --check` fails |
| Editing any file over ~10KB or at the tail | `toolbox.py safe_edit` or `chunk_write.py` | Same reason |
| Inserting a block at a known anchor line | `toolbox.py anchor_insert` | Refuses ambiguous anchors, verifies after |
| Creating a NEW large file (>60KB) | `chunk_write.py` | Chunked fsync + post-run sanity |
| Before committing anything | `toolbox.py sanity` | Catches broken JS across the repo in one pass |
| Before committing a specific edit | `toolbox.py sanity_file <path>` | Single-file check |
| Stuck `.git/index.lock` or similar | `toolbox.py free_locks` | Renames stuck locks aside (only working approach on Windows-mounted FS) |
| `main.js` tail missing `app.on()` closers | `toolbox.py fix_main_tail` | Restores the standard closer block |
| Multi-block sprint, want to save mid-way | `toolbox.py checkpoint_commit "msg"` | Runs sanity + free_locks + `git add -A` + commit. Refuses commit if sanity fails. |
| Suspecting agent contamination in the repo | `toolbox.py grep_antipatterns` | Scans for bash `\!=`, double-backslash-quote, `spawn` re-decl, inline onclick+apostrophe |
| Unsure if a specific JS function is closed | `toolbox.py func_balance <file>` | Per-function brace walker; catches silent unclosed functions before `node --check` does |

---

## How to use

```bash
# Inspect
python3 scripts/agent/toolbox.py help

# Safe edit
python3 scripts/agent/toolbox.py safe_edit main.js "const x = 1;" "const x = 2;"

# Insert at anchor
python3 scripts/agent/toolbox.py anchor_insert main.js "// SYNC_BRIDGE_TOOLS_START" "new content here" after

# Full repo sanity
python3 scripts/agent/toolbox.py sanity

# Single file sanity
python3 scripts/agent/toolbox.py sanity_file app/index.html

# Large file write (avoids truncation on files > 60KB)
python3 scripts/agent/chunk_write.py app/plugins/big-new-plugin.js --from-file /tmp/source.js

# Mid-sprint checkpoint commit
python3 scripts/agent/toolbox.py checkpoint_commit "v8.6.7 ckpt 3/5 — wire thing"

# Detect bash/JS contamination in the repo
python3 scripts/agent/toolbox.py grep_antipatterns

# Per-function brace balance
python3 scripts/agent/toolbox.py func_balance main.js
```

---

## Post-run verification (what every subcommand does automatically)

| Subcommand | Post-run check |
|---|---|
| `safe_edit` | `node --check` on `.js`; rolls back from `.bak` if broken. Brace-check warning on `.html`. |
| `anchor_insert` | `node --check` on `.js`. |
| `sanity` | Runs `node --check` on every non-excluded `.js` + brace-check on `index.html` + antipattern scan. |
| `sanity_file` | Extension-specific: `.js` → `node --check`, `.html` → brace-balance, `.json` → `json.load` parse. |
| `fix_main_tail` | `node --check` after restoring tail. Dies if result doesn't parse. |
| `checkpoint_commit` | Runs full `sanity` BEFORE `git add -A`. Refuses commit if sanity fails. |
| `chunk_write.py` | Byte-for-byte verify + sha256 + post-run `sanity_file` on the target. |

---

## Test harness

`test_harness.py` exercises every subcommand against disposable workspaces.

```bash
python3 scripts/agent/test_harness.py
```

Exit 0 means all pass. Run this after any change to `toolbox.py` or `chunk_write.py`. The gate for introducing this toolkit to the agent workflow was "all tests green" — and they are.

Current: **15 tests, 15 pass, ~12s runtime.**

---

## Known anti-patterns this toolkit catches

Every one came from a real bug in BVC's history:

1. `\!=` / `\!!` — bash heredoc history expansion mangled `!=` comparisons in agent-generated Python.
2. Two backslashes followed by single-quote — triggered v8.3.41 parse crash (CLAUDE.md tripwire #3).
3. Re-declaring `spawn` locally in main.js — collides with top-level import (tripwire #1).
4. Inline `onclick=` with apostrophe — breaks when the quoted string contains it (tripwire #4).

---

## Plugin-ification path (future)

When `C:\Users\Jacob\Desktop\script-book\` folder exists, extract as a standalone plugin per the BVC convention:

1. `mkdir C:\Users\Jacob\Desktop\script-book`
2. `mkdir C:\Users\Jacob\Desktop\script-book\agent`
3. `mv v3-ipc/scripts/agent/*.py C:\Users\Jacob\Desktop\script-book\agent\`
4. Add `plugin.json` with `id: "script-book"`, `owner: "agent-tools"`
5. Add entry to `v3-ipc/plugins.json`
6. Move this `README.md` + new `CLAUDE.md` into the plugin root
7. `sync-plugins.js` mirrors into `v3-ipc/app/plugins/script-book/`
8. Eventually publish on **VIKS BITS** (external plugin marketplace) so any BVC user can install it

Until then, scripts live in-repo. Agents reference them via the paths above.

---

## Author's note to the next agent

When you read this, you probably just hit one of these gotchas and found this README while looking for help. The gate-kept rule going forward:

> **If you're about to Edit or Write `main.js` (or any file over ~10KB where the edit is near the tail), STOP. Use `toolbox.py safe_edit` or `chunk_write.py` instead.**

Every shortcut costs a tail-rebuild. Every tail-rebuild risks losing an hour of work. The toolkit exists because we kept paying that cost.

Read `BUILD-PLAYBOOK.md §7` for the full archaeology.
