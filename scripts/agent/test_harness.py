#!/usr/bin/env python3
# test_harness.py — smoke test every toolbox.py subcommand against a disposable workspace.
#
# Usage: python3 test_harness.py
# Exit code: 0 if all tests pass, non-zero otherwise.
#
# Every test is self-contained: creates temp files in /tmp/toolbox-test-*, runs the
# real toolbox command against them, asserts expected outcome. No state on repo.
#
# This is the gate before script-book is introduced to the agent workflow.
# Per Jacob's ask: "test them all to see how they perform before we introduce them."

import os, sys, subprocess, tempfile, shutil, json, time

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLBOX = os.path.join(HERE, 'toolbox.py')
CHUNK_WRITE = os.path.join(HERE, 'chunk_write.py')

PASS = []
FAIL = []

def run(args, cwd=None, check=False):
    r = subprocess.run(args, capture_output=True, text=True, cwd=cwd)
    return r

def tmp_workspace():
    """Make a disposable workspace. Chdir-able. Cleanup is the caller's."""
    d = tempfile.mkdtemp(prefix='toolbox-test-')
    return d

def _assert(name, condition, detail=''):
    if condition:
        PASS.append(name)
        print(f'  ✓ {name}')
    else:
        FAIL.append((name, detail))
        print(f'  ✗ {name} — {detail}')

# ──────────────────────────────────────────────────────────────────────
#  Tests
# ──────────────────────────────────────────────────────────────────────

def test_help():
    print('\n[test] help')
    r = run(['python3', TOOLBOX, 'help'])
    _assert('help prints subcommand list',
            r.returncode == 0 and 'safe_edit' in r.stdout and 'sanity' in r.stdout,
            detail=f'rc={r.returncode} stdout_len={len(r.stdout)}')

def test_safe_edit_success():
    print('\n[test] safe_edit (happy path)')
    ws = tmp_workspace()
    try:
        target = os.path.join(ws, 'hello.js')
        with open(target, 'w') as f: f.write("console.log('hello');\n")
        r = run(['python3', TOOLBOX, 'safe_edit', target, "hello", "world"])
        content = open(target).read()
        _assert('safe_edit replaces unique match',
                r.returncode == 0 and "world" in content and "hello" not in content,
                detail=f'rc={r.returncode} content={content!r} stdout={r.stdout!r}')
    finally:
        shutil.rmtree(ws, ignore_errors=True)

def test_safe_edit_refuses_ambiguous():
    print('\n[test] safe_edit refuses ambiguous match')
    ws = tmp_workspace()
    try:
        target = os.path.join(ws, 'ambig.js')
        with open(target, 'w') as f: f.write("var x = 'foo';\nvar y = 'foo';\n")
        r = run(['python3', TOOLBOX, 'safe_edit', target, "foo", "bar"])
        content = open(target).read()
        _assert('safe_edit refuses 2-match (exits non-zero)',
                r.returncode != 0 and "foo" in content and "bar" not in content,
                detail=f'rc={r.returncode} content changed? {"bar" in content}')
    finally:
        shutil.rmtree(ws, ignore_errors=True)

def test_safe_edit_rollback_on_syntax_break():
    print('\n[test] safe_edit rolls back when edit creates broken JS')
    ws = tmp_workspace()
    try:
        target = os.path.join(ws, 'good.js')
        orig = "function foo() { return 42; }\n"
        with open(target, 'w') as f: f.write(orig)
        # An edit that breaks syntax (remove closing brace)
        r = run(['python3', TOOLBOX, 'safe_edit', target, "return 42; }", "return 42;"])
        content = open(target).read()
        _assert('safe_edit rolled back broken edit',
                r.returncode != 0 and content == orig,
                detail=f'rc={r.returncode} content_matches_orig={content == orig} content={content!r}')
    finally:
        shutil.rmtree(ws, ignore_errors=True)

def test_anchor_insert():
    print('\n[test] anchor_insert (insert after)')
    ws = tmp_workspace()
    try:
        target = os.path.join(ws, 'anchor.js')
        with open(target, 'w') as f: f.write("// ANCHOR\nconst x = 1;\n")
        r = run(['python3', TOOLBOX, 'anchor_insert', target, "// ANCHOR", "const y = 2;", "after"])
        content = open(target).read()
        _assert('anchor_insert after landed',
                r.returncode == 0 and "const y = 2;" in content and content.index("const y = 2;") > content.index("ANCHOR"),
                detail=f'rc={r.returncode} content={content!r}')
    finally:
        shutil.rmtree(ws, ignore_errors=True)

def test_sanity_file_ok():
    print('\n[test] sanity_file (valid JS)')
    ws = tmp_workspace()
    try:
        target = os.path.join(ws, 'ok.js')
        with open(target, 'w') as f: f.write("console.log(1 + 2);\n")
        r = run(['python3', TOOLBOX, 'sanity_file', target])
        _assert('sanity_file passes clean JS',
                r.returncode == 0 and 'ok ' in r.stdout,
                detail=f'rc={r.returncode} stdout={r.stdout!r}')
    finally:
        shutil.rmtree(ws, ignore_errors=True)

def test_sanity_file_broken_js():
    print('\n[test] sanity_file (broken JS)')
    ws = tmp_workspace()
    try:
        target = os.path.join(ws, 'broken.js')
        with open(target, 'w') as f: f.write("function broken(  {\n")
        r = run(['python3', TOOLBOX, 'sanity_file', target])
        _assert('sanity_file flags broken JS',
                r.returncode != 0 and 'FAIL' in r.stdout,
                detail=f'rc={r.returncode} stdout={r.stdout!r}')
    finally:
        shutil.rmtree(ws, ignore_errors=True)

def test_sanity_file_json_valid():
    print('\n[test] sanity_file (valid JSON)')
    ws = tmp_workspace()
    try:
        target = os.path.join(ws, 'ok.json')
        with open(target, 'w') as f: f.write('{"a": 1, "b": [2, 3]}\n')
        r = run(['python3', TOOLBOX, 'sanity_file', target])
        _assert('sanity_file passes valid JSON',
                r.returncode == 0 and 'ok ' in r.stdout,
                detail=f'rc={r.returncode} stdout={r.stdout!r}')
    finally:
        shutil.rmtree(ws, ignore_errors=True)

def test_sanity_file_json_broken():
    print('\n[test] sanity_file (broken JSON)')
    ws = tmp_workspace()
    try:
        target = os.path.join(ws, 'broken.json')
        with open(target, 'w') as f: f.write('{"a": 1,')
        r = run(['python3', TOOLBOX, 'sanity_file', target])
        _assert('sanity_file flags broken JSON',
                r.returncode != 0,
                detail=f'rc={r.returncode} stdout={r.stdout!r}')
    finally:
        shutil.rmtree(ws, ignore_errors=True)

def test_func_balance_ok():
    print('\n[test] func_balance (balanced functions)')
    ws = tmp_workspace()
    try:
        target = os.path.join(ws, 'balanced.js')
        with open(target, 'w') as f:
            f.write("""function foo() {
  if (true) { return 1; }
  return 2;
}
async function bar(x) {
  return x * 2;
}
""")
        r = run(['python3', TOOLBOX, 'func_balance', target])
        _assert('func_balance passes balanced JS',
                r.returncode == 0 and 'ok ' in r.stdout,
                detail=f'rc={r.returncode} stdout={r.stdout!r}')
    finally:
        shutil.rmtree(ws, ignore_errors=True)

def test_func_balance_unclosed():
    print('\n[test] func_balance (unclosed function)')
    ws = tmp_workspace()
    try:
        target = os.path.join(ws, 'unclosed.js')
        # Function that opens { but never closes
        with open(target, 'w') as f:
            f.write("function broken() {\n  if (x) { return 1;\n// missing closes\n")
        r = run(['python3', TOOLBOX, 'func_balance', target])
        _assert('func_balance detects unclosed function',
                r.returncode != 0 and 'broken' in r.stdout,
                detail=f'rc={r.returncode} stdout={r.stdout!r}')
    finally:
        shutil.rmtree(ws, ignore_errors=True)

def test_grep_antipatterns_runs():
    print('\n[test] grep_antipatterns runs and reports (repo-scoped)')
    # This command is intentionally repo-scoped (chdirs to ROOT). It finds REAL
    # tripwire patterns in the checked-in code. Test verifies it runs + reports.
    r = run(['python3', TOOLBOX, 'grep_antipatterns'])
    # Either found issues (rc=1, lists them) or clean (rc=0, says "ok no anti-patterns")
    ok = (r.returncode in (0, 1)) and ('grep_antipatterns' in r.stdout or 'WARN' in r.stdout or 'ok' in r.stdout)
    _assert('grep_antipatterns runs and reports',
            ok,
            detail=f'rc={r.returncode} stdout={r.stdout!r}')

def test_chunk_write_roundtrip():
    print('\n[test] chunk_write small file roundtrip')
    ws = tmp_workspace()
    try:
        source = os.path.join(ws, 'source.js')
        target = os.path.join(ws, 'target.js')
        content = "// hello\nfunction greet() { return 'hi'; }\n" * 100  # ~4KB
        with open(source, 'w') as f: f.write(content)
        r = run(['python3', CHUNK_WRITE, target, '--from-file', source])
        read_back = open(target).read()
        _assert('chunk_write roundtrip bytes match',
                r.returncode == 0 and read_back == content,
                detail=f'rc={r.returncode} sizes match? {len(read_back) == len(content)}')
    finally:
        shutil.rmtree(ws, ignore_errors=True)

def test_chunk_write_large():
    print('\n[test] chunk_write large file (80KB — past the truncation threshold)')
    ws = tmp_workspace()
    try:
        source = os.path.join(ws, 'big.js')
        target = os.path.join(ws, 'big-target.js')
        # 80KB of parseable JS
        content = "".join("var x" + str(i) + " = " + str(i) + ";\n" for i in range(6000))  # ~80KB of unique declarations
        with open(source, 'w') as f: f.write(content)
        r = run(['python3', CHUNK_WRITE, target, '--from-file', source])
        size_ok = os.path.getsize(target) == len(content)
        parses = run(['/usr/bin/node', '--check', target]).returncode == 0
        _assert('chunk_write survives 80KB + post-sanity passes',
                r.returncode == 0 and size_ok and parses,
                detail=f'rc={r.returncode} size_ok={size_ok} parses={parses}')
    finally:
        shutil.rmtree(ws, ignore_errors=True)

def test_sanity_full():
    """Run sanity on the real v3-ipc repo. Shouldn't regress."""
    print('\n[test] sanity (full repo) — non-regression')
    repo = os.path.dirname(os.path.dirname(HERE))
    r = run(['python3', TOOLBOX, 'sanity'], cwd=repo)
    # We don't require clean (repo has _iterations/ noise and excluded paths);
    # we require it runs to completion and reports a count.
    _assert('sanity runs to completion',
            'checking' in r.stdout and 'parse clean' in r.stdout,
            detail=f'rc={r.returncode} stdout_tail={r.stdout[-300:]!r}')

# ──────────────────────────────────────────────────────────────────────

TESTS = [
    test_help,
    test_safe_edit_success,
    test_safe_edit_refuses_ambiguous,
    test_safe_edit_rollback_on_syntax_break,
    test_anchor_insert,
    test_sanity_file_ok,
    test_sanity_file_broken_js,
    test_sanity_file_json_valid,
    test_sanity_file_json_broken,
    test_func_balance_ok,
    test_func_balance_unclosed,
    test_grep_antipatterns_runs,
    test_chunk_write_roundtrip,
    test_chunk_write_large,
    test_sanity_full,
]

def main():
    start = time.time()
    print(f'[test_harness] running {len(TESTS)} tests against {TOOLBOX}\n')
    for t in TESTS:
        try:
            t()
        except Exception as e:
            FAIL.append((t.__name__, f'CRASHED: {e}'))
            print(f'  ✗✗ {t.__name__} CRASHED: {e}')
    dt = time.time() - start
    print(f'\n{"=" * 60}')
    print(f'RESULTS  ({dt:.2f}s)')
    print(f'  passed: {len(PASS)}')
    print(f'  failed: {len(FAIL)}')
    for name, detail in FAIL:
        print(f'    ✗ {name}: {detail}')
    print(f'{"=" * 60}')
    sys.exit(0 if not FAIL else 1)

if __name__ == '__main__':
    main()
