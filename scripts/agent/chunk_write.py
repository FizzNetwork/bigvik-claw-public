#!/usr/bin/env python3
# chunk_write.py — chunked-writer for large NEW file content.
#
# WHY: the Edit/Write tool layer has a truncation bug on large writes (BUILD-PLAYBOOK §7).
# Empirically: writes under ~60KB usually land clean; over that, tails get cut.
# This script accepts content from a source file (or stdin) and writes it to the
# target in chunks, fsync-ing between each, verifying byte-for-byte at the end.
#
# Usage:
#   # from a source file (recommended):
#   python3 chunk_write.py <target_path> --from-file <source_path>
#
#   # from stdin:
#   cat mybig.js | python3 chunk_write.py <target_path> --from-stdin
#
#   # then run sanity:
#   python3 toolbox.py sanity_file <target_path>
#
# Default chunk size: 32KB. Adjust with --chunk N if needed.

import os, sys, time, hashlib

def die(msg, code=1):
    print(f'[chunk_write] ERROR: {msg}', file=sys.stderr)
    sys.exit(code)

def main():
    if len(sys.argv) < 3:
        print('Usage: python3 chunk_write.py <target> --from-file <src> [--chunk N]')
        print('       python3 chunk_write.py <target> --from-stdin          [--chunk N]')
        sys.exit(2)

    target = sys.argv[1]
    mode = sys.argv[2]
    chunk_size = 32 * 1024   # 32KB default

    # parse optional --chunk
    if '--chunk' in sys.argv:
        i = sys.argv.index('--chunk')
        if i + 1 < len(sys.argv):
            chunk_size = int(sys.argv[i + 1]) * 1024
            print(f'[chunk_write] chunk_size set to {chunk_size} bytes')

    # gather content
    if mode == '--from-file':
        if len(sys.argv) < 4: die('--from-file needs a source path')
        source = sys.argv[3]
        if not os.path.exists(source): die(f'source missing: {source}')
        with open(source, 'rb') as fh: content = fh.read()
        print(f'[chunk_write] source: {source} ({len(content)} bytes)')
    elif mode == '--from-stdin':
        content = sys.stdin.buffer.read()
        print(f'[chunk_write] from stdin: {len(content)} bytes')
    else:
        die(f'unknown mode: {mode}')

    if not content:
        die('empty content')

    # write via tmp + chunked fsync
    directory = os.path.dirname(os.path.abspath(target))
    if directory and not os.path.exists(directory):
        os.makedirs(directory, exist_ok=True)

    tmp = target + '.tmp.' + str(os.getpid()) + '.' + str(int(time.time() * 1e6))
    expected_hash = hashlib.sha256(content).hexdigest()

    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    try:
        written = 0
        while written < len(content):
            end = min(written + chunk_size, len(content))
            buf = content[written:end]
            n = os.write(fd, buf)
            if n != len(buf):
                die(f'short write: asked {len(buf)}, got {n} at offset {written}')
            os.fsync(fd)
            written += n
            # progress for large files
            if len(content) > 100_000:
                pct = 100 * written // len(content)
                print(f'\r[chunk_write] {written}/{len(content)} bytes ({pct}%)', end='', flush=True)
        if len(content) > 100_000: print()   # newline after progress
        os.fsync(fd)
    finally:
        os.close(fd)

    os.replace(tmp, target)

    # verify: size + byte-for-byte + sha256
    size = os.path.getsize(target)
    if size != len(content):
        die(f'SIZE MISMATCH after write: wrote {len(content)}, disk has {size}. Target may be corrupt at {target}')

    with open(target, 'rb') as fh: read_back = fh.read()
    if read_back != content:
        die(f'CONTENT MISMATCH after write. disk sha256={hashlib.sha256(read_back).hexdigest()} vs expected {expected_hash}')

    # sync the dir too (helps Windows-mounted FS flush metadata)
    try:
        dir_fd = os.open(directory, os.O_RDONLY)
        try: os.fsync(dir_fd)
        except: pass  # not all OSes support fsync on dirs
        finally: os.close(dir_fd)
    except: pass

    print(f'[chunk_write] ✓ {target} written {len(content)} bytes in {len(content) // chunk_size + 1} chunks of {chunk_size}')
    print(f'[chunk_write]   sha256: {expected_hash}')

    # POST-RUN SANITY (always — fail loud if the write looks fine but the content doesn't parse).
    # Invokes toolbox.py sanity_file so any extension rule (js → node --check, html → brace,
    # json → parse) is applied consistently.
    import subprocess
    toolbox = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'toolbox.py')
    if os.path.exists(toolbox):
        r = subprocess.run(['python3', toolbox, 'sanity_file', target], capture_output=True, text=True)
        print('[chunk_write] post-run sanity:')
        for line in r.stdout.splitlines(): print(f'  | {line}')
        if r.returncode != 0:
            print('[chunk_write] ✗ POST-RUN SANITY FAILED — target wrote clean but content broken')
            sys.exit(1)
    print('[chunk_write] ✓ sanity passed')

if __name__ == '__main__':
    main()
