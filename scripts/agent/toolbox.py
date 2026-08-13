#!/usr/bin/env python3
# toolbox.py -- safe-edit utility belt for agents working on BVC.
#
# Companion to app/plugins/dc-connectors.js. DC is read/verify; toolbox is WRITE.
# Every write here is:
#   1. Python-based (bypasses the Edit/Write truncation bug -- BUILD-PLAYBOOK section 7)
#   2. Atomic: read -> transform in memory -> temp file -> os.replace -> fsync -> verify
#   3. Self-verifying: node --check after .js edit, brace-balance after .html edit
#   4. Git-checkpointable: optional commit-after-success via checkpoint_commit
#
# Subcommands:
#   safe_edit <file> <find> <replace>        find/replace (must match exactly once), verify, rollback-on-break
#   anchor_insert <file> <anchor> <payload> [before|after]   insert block at anchor, verify
#   sanity                                    full repo sanity (node --check all .js, brace-balance index.html)
#   sanity_file <file>                        single-file sanity (js/html/json)
#   free_locks                                mv stuck .git/*.lock files aside (Windows-mounted FS)
#   fix_main_tail                             restore missing app.on() closers at main.js tail
#   checkpoint_commit <msg>                   free_locks + git add -A + commit (mid-sprint safe-save)
#   grep_antipatterns                         scan for bash-escape contamination + JS tripwires
#   func_balance <file>                       per-function brace balance (catches unclosed functions)
#   help                                      this message
#
# All strings are ASCII-safe (no em-dash, no curly quotes, no smart chars) so Python
# parse is bulletproof across edits.

import os, sys, subprocess, glob, time, re, shutil, json

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))

# ------------------------------------------------------------
# Atomic write primitive
# ------------------------------------------------------------

def atomic_write(path, content):
    path = os.path.abspath(path)
    tmp = path + '.tmp.' + str(os.getpid()) + '.' + str(int(time.time() * 1e6))
    data = content.encode('utf-8') if isinstance(content, str) else content
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    try:
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, path)
    size = os.path.getsize(path)
    if size != len(data):
        raise RuntimeError('atomic_write size mismatch: wrote ' + str(len(data)) + ', disk has ' + str(size))
    with open(path, 'rb') as fh:
        if fh.read() != data:
            raise RuntimeError('atomic_write content mismatch')
    return len(data)


def node_check(path):
    r = subprocess.run(['/usr/bin/node', '--check', path], capture_output=True, text=True)
    return (r.returncode == 0, r.stderr.strip())


def brace_check(path):
    dc = os.path.join(ROOT, 'app', 'plugins', 'dc-connectors.js')
    if not os.path.exists(dc):
        return (None, 'dc-connectors.js not found')
    r = subprocess.run(['/usr/bin/node', dc, 'brace-check', path], capture_output=True, text=True)
    m = re.search(r'Balance:\s*(-?\d+)', r.stdout)
    if m:
        return (int(m.group(1)), r.stdout.strip())
    return (None, (r.stdout or r.stderr).strip())


def die(msg):
    print('[toolbox] ERROR: ' + msg, file=sys.stderr)
    sys.exit(1)


# ------------------------------------------------------------
# Subcommands
# ------------------------------------------------------------

def cmd_safe_edit(args):
    """safe_edit <file> <find> <replace>"""
    if len(args) < 3:
        die('safe_edit needs: <file> <find> <replace>')
    path, find, replace = args[0], args[1], args[2]
    with open(path, 'r', encoding='utf-8', errors='replace') as fh:
        orig = fh.read()
    n = orig.count(find)
    if n == 0:
        die('safe_edit: pattern not found in ' + path)
    if n > 1:
        die('safe_edit: pattern matches ' + str(n) + ' times (refusing ambiguous)')
    new = orig.replace(find, replace, 1)
    if new == orig:
        die('safe_edit: no-op (find == replace)')
    backup = path + '.bak.' + str(int(time.time() * 1e6))
    atomic_write(backup, orig)
    atomic_write(path, new)
    if path.endswith('.js'):
        ok, err = node_check(path)
        if not ok:
            shutil.copyfile(backup, path)
            die('safe_edit: node --check FAILED post-edit; ROLLED BACK\n' + err)
    elif path.endswith('.html'):
        bal, _ = brace_check(path)
        if bal is not None:
            print('[safe_edit] brace balance: ' + str(bal) + ' (HTML can have non-code braces)')
    os.remove(backup)
    print('[safe_edit] ok ' + path + ' (' + str(len(orig)) + ' -> ' + str(len(new)) + ' bytes)')


def cmd_anchor_insert(args):
    """anchor_insert <file> <anchor> <payload> [before|after]"""
    if len(args) < 3:
        die('anchor_insert needs: <file> <anchor> <payload> [before|after]')
    path, anchor, payload = args[0], args[1], args[2]
    where = args[3] if len(args) > 3 else 'after'
    if where not in ('before', 'after'):
        die('4th arg must be "before" or "after"')
    with open(path, 'r', encoding='utf-8', errors='replace') as fh:
        lines = fh.readlines()
    hits = [i for i, line in enumerate(lines) if anchor in line]
    if not hits:
        die('anchor_insert: anchor not found: ' + anchor)
    if len(hits) > 1:
        die('anchor_insert: anchor matches ' + str(len(hits)) + ' lines (tighten pattern)')
    idx = hits[0]
    payload_parts = payload.split('\n')
    insert_at = idx if where == 'before' else idx + 1
    new_lines = list(lines[:insert_at])
    for p in payload_parts:
        new_lines.append(p + ('\n' if not p.endswith('\n') else ''))
    new_lines.extend(lines[insert_at:])
    new_content = ''.join(new_lines)
    atomic_write(path, new_content)
    if path.endswith('.js'):
        ok, err = node_check(path)
        if not ok:
            die('anchor_insert: node --check FAILED\n' + err)
    print('[anchor_insert] ok ' + path + ' line ' + str(insert_at))


def cmd_sanity(args):
    """Full repo sanity."""
    cwd = os.getcwd()
    problems = 0
    js_files = glob.glob('**/*.js', recursive=True)
    skip = ('node_modules', 'dist/', 'versions/', '_iterations/', '.bak.')
    js_files = [f for f in js_files if not any(s in f for s in skip)]
    print('[sanity] checking ' + str(len(js_files)) + ' JS files in ' + cwd)
    for f in js_files:
        ok, err = node_check(f)
        if not ok:
            problems += 1
            first = err.splitlines()[0] if err else 'parse error'
            print('  FAIL ' + f + ': ' + first)
    print('[sanity] JS: ' + str(len(js_files) - problems) + '/' + str(len(js_files)) + ' parse clean')
    idx = 'app/index.html'
    if os.path.exists(idx):
        bal, _ = brace_check(idx)
        print('[sanity] index.html brace balance: ' + str(bal))
    ap = _antipatterns(js_files)
    if ap:
        problems += ap
    return 0 if problems == 0 else 1


def _antipatterns(files):
    count = 0
    bs_bang = chr(92) + chr(33)
    checks = [
        (bs_bang + '=',   'bash-escaped bang-eq (heredoc history expansion)'),
        (bs_bang + '!',   'bash-escaped bang-bang'),
        (chr(92) + chr(92) + chr(39),  'two backslashes then single-quote (JS string tripwire #3)'),
    ]
    for f in files:
        try:
            with open(f, 'r', encoding='utf-8', errors='replace') as fh:
                t = fh.read()
        except Exception:
            continue
        for needle, desc in checks:
            if needle in t:
                count += 1
                print('  WARN ' + f + ': ' + desc)
    return count


def cmd_sanity_file(args):
    """sanity_file <path>"""
    if not args:
        die('sanity_file needs: <path>')
    path = args[0]
    if path.endswith('.js'):
        ok, err = node_check(path)
        if ok:
            print('[sanity_file] ok ' + path)
            return 0
        print('[sanity_file] FAIL ' + path + ': ' + err.splitlines()[0])
        return 1
    if path.endswith('.html') or path.endswith('.htm'):
        bal, _ = brace_check(path)
        print('[sanity_file] ' + path + ' brace balance: ' + str(bal))
        return 0
    if path.endswith('.json'):
        try:
            with open(path) as fh:
                json.load(fh)
            print('[sanity_file] ok ' + path + ' (JSON valid)')
            return 0
        except Exception as e:
            print('[sanity_file] FAIL ' + path + ': ' + str(e))
            return 1
    print('[sanity_file] unknown extension for ' + path + ' (ok)')
    return 0


def cmd_free_locks(args):
    freed = []
    for pat in ['.git/*.lock', '.git/objects/**/tmp_obj_*']:
        for lock in glob.glob(pat, recursive=True):
            stale = lock + '.stale.' + str(int(time.time() * 1e6))
            try:
                os.rename(lock, stale)
                freed.append(lock)
                print('  freed: ' + lock)
            except Exception as e:
                print('  skip ' + lock + ': ' + str(e))
    print('[free_locks] ' + str(len(freed)) + ' freed')


def cmd_fix_main_tail(args):
    path = 'main.js'
    with open(path, 'r', encoding='utf-8', errors='replace') as fh:
        t = fh.read()
    tail_chunk = t[-3000:]
    closers = ['window-all-closed', 'before-quit', 'activate']
    missing = [c for c in closers if ("app.on('" + c + "'") not in tail_chunk]
    if not missing:
        print('[fix_main_tail] all 3 closers present')
        return 0
    print('[fix_main_tail] missing: ' + ', '.join(missing))
    cut = -1
    for c in closers:
        i = t.rfind("app.on('" + c + "'")
        if i > cut:
            cut = i
    if cut > 0:
        ls = t.rfind('\n', 0, cut)
        if ls > 0:
            t = t[:ls + 1]
    new_tail = (
        "app.on('window-all-closed', () => {\n"
        "  killChildren();\n"
        "  app.quit();\n"
        "});\n\n"
        "app.on('before-quit', killChildren);\n\n"
        "app.on('activate', () => {\n"
        "  if (!mainWindow) createWindow();\n"
        "});\n"
    )
    atomic_write(path, t + new_tail)
    ok, err = node_check(path)
    if not ok:
        die('[fix_main_tail] node --check FAILED after restore:\n' + err)
    print('[fix_main_tail] ok, ' + str(os.path.getsize(path)) + ' bytes')
    return 0


def cmd_checkpoint_commit(args):
    """checkpoint_commit <commit message> -- free_locks + git add -A + sanity + commit."""
    if not args:
        die('checkpoint_commit needs: <msg>')
    msg = ' '.join(args)
    # free locks first
    for pat in ['.git/*.lock']:
        for lock in glob.glob(pat, recursive=True):
            try:
                os.rename(lock, lock + '.stale.' + str(int(time.time() * 1e6)))
            except Exception:
                pass
    # run sanity over repo first -- refuse commit if broken
    rc = cmd_sanity([])
    if rc != 0:
        die('checkpoint_commit: sanity FAILED, refusing to commit')
    r1 = subprocess.run(['git', 'add', '-A'], capture_output=True, text=True)
    if r1.returncode:
        die('git add failed: ' + r1.stderr)
    r2 = subprocess.run(['git', 'commit', '-m', msg], capture_output=True, text=True)
    print(r2.stdout)
    if r2.returncode and 'nothing to commit' not in r2.stdout:
        print(r2.stderr, file=sys.stderr)
        return 1
    return 0


def cmd_grep_antipatterns(args):
    js_files = glob.glob('**/*.js', recursive=True)
    skip = ('node_modules', 'dist/', 'versions/', '_iterations/', '.bak.')
    js_files = [f for f in js_files if not any(s in f for s in skip)]
    count = _antipatterns(js_files)
    if count == 0:
        print('[grep_antipatterns] ok no anti-patterns')
    else:
        print('[grep_antipatterns] ' + str(count) + ' occurrences')
    return 0 if count == 0 else 1


def cmd_func_balance(args):
    """func_balance <file> -- per-function brace balance."""
    if not args:
        die('func_balance needs: <file>')
    path = args[0]
    with open(path, 'r', encoding='utf-8', errors='replace') as fh:
        src = fh.read()
    problems = []
    for m in re.finditer(r'^(?:async\s+)?function\s+(\w+)\s*\([^)]*\)\s*\{', src, re.M):
        name = m.group(1)
        start = m.end() - 1
        depth = 1
        i = start + 1
        in_str = None
        in_line_comment = False
        in_block_comment = False
        while i < len(src) and depth > 0:
            c = src[i]
            nxt = src[i+1] if i + 1 < len(src) else ''
            if in_line_comment:
                if c == '\n':
                    in_line_comment = False
            elif in_block_comment:
                if c == '*' and nxt == '/':
                    in_block_comment = False
                    i += 1
            elif in_str:
                if c == '\\':
                    i += 1
                elif c == in_str:
                    in_str = None
            else:
                if c == '/' and nxt == '/':
                    in_line_comment = True
                    i += 1
                elif c == '/' and nxt == '*':
                    in_block_comment = True
                    i += 1
                elif c in ('"', "'", '`'):
                    in_str = c
                elif c == '{':
                    depth += 1
                elif c == '}':
                    depth -= 1
            i += 1
        if depth != 0:
            line_no = src[:start].count('\n') + 1
            problems.append((name, line_no, depth))
    if not problems:
        print('[func_balance] ok ' + path + ' all top-level functions close cleanly')
        return 0
    print('[func_balance] FAIL ' + path + ':')
    for name, line, depth in problems:
        print('    function ' + name + '() at line ' + str(line) + ': depth ended at ' + str(depth))
    return 1


def cmd_help(args):
    print(__doc__ or '')
    print('Subcommands:')
    for name, fn in COMMANDS.items():
        doc = (fn.__doc__ or '').strip().split('\n')[0]
        print('  ' + name.ljust(22) + ' ' + doc)


COMMANDS = {
    'safe_edit':          cmd_safe_edit,
    'anchor_insert':      cmd_anchor_insert,
    'sanity':             cmd_sanity,
    'sanity_file':        cmd_sanity_file,
    'free_locks':         cmd_free_locks,
    'fix_main_tail':      cmd_fix_main_tail,
    'checkpoint_commit':  cmd_checkpoint_commit,
    'grep_antipatterns':  cmd_grep_antipatterns,
    'func_balance':       cmd_func_balance,
    'help':               cmd_help,
}


def main():
    # chdir to ROOT only if the command needs repo-relative behavior.
    # Keep commands that take absolute paths (safe_edit, sanity_file, etc.) cwd-independent.
    if len(sys.argv) < 2:
        cmd_help([])
        return 0
    cmd = sys.argv[1]
    if cmd not in COMMANDS:
        die('unknown subcommand: ' + cmd + '. Run: python3 toolbox.py help')
    # Repo-scoped commands chdir to ROOT
    if cmd in ('sanity', 'free_locks', 'fix_main_tail', 'checkpoint_commit', 'grep_antipatterns'):
        os.chdir(ROOT)
    try:
        rc = COMMANDS[cmd](sys.argv[2:])
        sys.exit(rc or 0)
    except SystemExit:
        raise
    except Exception as e:
        die(cmd + ' crashed: ' + str(e))


if __name__ == '__main__':
    main()
