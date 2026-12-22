#!/usr/bin/env python3
"""Moves the `path:line` citations in SECURITY.md after code edits.

  cites.py [--base REF] [--write]     run from the checkout root; REF defaults to HEAD

Takes the citations that were right at REF (lines of SECURITY.md unchanged since REF) and follows
each cited line to where it is now. Prints every move; --write applies them. A cited line that was
itself edited or removed can't be followed, nor can one in a file that is gone or was renamed: each is
listed under CHECK, to look at by hand. A citation you added since REF is yours to get right.
"""
import difflib, re, subprocess, sys

args = sys.argv[1:]
base = (args[args.index('--base') + 1:] + [''])[0] if '--base' in args else 'HEAD'
write = '--write' in args
LEDGER = 'SECURITY.md'
CITE = re.compile(r'((?:apps|ops|docs|\.github)/[\w./()\[\]-]+\.\w+):(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)')


def at(ref, path):
    r = subprocess.run(['git', 'show', f'{ref}:{path}'], capture_output=True, text=True)
    return r.stdout.splitlines() if r.returncode == 0 else None


def now(path):
    try:
        with open(path, encoding='utf8') as f:
            return f.read().splitlines()
    except FileNotFoundError:
        return None


# Without this, a mistyped REF has no ledger to compare with, and the result looks clean.
if not base or at(base, LEDGER) is None:
    sys.exit(f'No {LEDGER} at {base!r}: check --base (a branch, tag or commit) and run from the checkout root')
maps = {}


def mapping(path):
    """Old line -> new line. None: the file didn't change. Empty: nothing in it can be followed."""
    if path not in maps:
        old, new = at(base, path), now(path)
        m = {} if new is None else None
        if old is not None and new is not None and old != new:
            m = {}
            for i, j, n in difflib.SequenceMatcher(None, old, new, autojunk=False).get_matching_blocks():
                m.update({i + k + 1: j + k + 1 for k in range(n)})
        maps[path] = m
    return maps[path]


old_ledger = set(at(base, LEDGER) or [])
lines, moved, check = now(LEDGER), 0, 0
for n, line in enumerate(lines):
    if line not in old_ledger:
        if any(mapping(m[1]) is not None for m in CITE.finditer(line)):
            print(f'{LEDGER}:{n + 1}: edited since {base}, citations not touched: check them')
        continue

    def fix(m):
        global moved, check
        mp = mapping(m[1])
        if mp is None:
            return m[0]

        def one(x):
            global check
            v = mp.get(int(x[0]))
            if v is None:
                check += 1
                print(f'CHECK {LEDGER}:{n + 1}  {m[1]}:{x[0]} was edited or removed, or its file is gone')
                return x[0]
            return str(v)

        new = re.sub(r'\d+', one, m[2])
        if new != m[2]:
            moved += 1
            print(f'{LEDGER}:{n + 1}  {m[1]}:{m[2]} -> {new}')
        return f'{m[1]}:{new}'

    lines[n] = CITE.sub(fix, line)
if write and moved:
    with open(LEDGER, 'w', encoding='utf8') as f:
        f.write('\n'.join(lines) + '\n')
print(f'{moved} moved{"" if write else " (dry run: add --write)"}, {check} to check')
