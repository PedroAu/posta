"""Source commit stamp carried inside a measured release artifact (lote E7).

The stamp is one inert comment line appended to ``app/intake-bootstrap.mjs``.
That artifact is listed, with its sha256, in ``release-manifest.json``; the
manifest digest names the release directory and is what the supervisor
selection pins. The release digest therefore binds the commit SHA and tree
hash without any change to the launcher's strict manifest schema.

This module only formats, parses and derives stamps. It never trusts a stamp
it did not derive from git, and it refuses a dirty working tree.
"""
import os
import re
import subprocess

PROTOCOL = 'POSTA_SOURCE_STAMP_V1'
_GIT_OID = re.compile(r'[0-9a-f]{40}')
_LINE = re.compile(rb'// POSTA_SOURCE_STAMP_V1 commit=([0-9a-f]{40}) tree=([0-9a-f]{40})\n')
GIT = '/usr/bin/git'


class StampError(RuntimeError):
    pass


def _fail():
    raise StampError('source stamp unavailable')


def render(commit, tree):
    if not (isinstance(commit, str) and isinstance(tree, str) and _GIT_OID.fullmatch(commit) and _GIT_OID.fullmatch(tree)):
        _fail()
    return ('// %s commit=%s tree=%s\n' % (PROTOCOL, commit, tree)).encode('ascii')


def stamp_bootstrap(bootstrap, state):
    """Append the stamp to a bootstrap that carries none yet."""
    if not isinstance(bootstrap, bytes) or not bootstrap.endswith(b'\n') or PROTOCOL.encode() in bootstrap:
        _fail()
    return bootstrap + render(state['commit'], state['tree'])


def extract(bootstrap):
    """Return {'commit','tree'} when the final line is the only stamp, else None.

    Anything that mentions the protocol but is not exactly one final stamp line
    raises: a malformed or duplicated stamp is never read as 'unstamped'.
    """
    if not isinstance(bootstrap, bytes):
        _fail()
    count = bootstrap.count(PROTOCOL.encode('ascii'))
    if count == 0:
        return None
    # Split on b'\n' only: the byte before the stamp must be a newline, so the stamp
    # is a complete line of its own and never trails other code on the same line.
    body = bootstrap[:-1] if bootstrap.endswith(b'\n') else None
    start = body.rfind(b'\n') if body is not None else -1
    match = _LINE.fullmatch(body[start + 1:] + b'\n') if start >= 0 else None
    if count != 1 or match is None:
        _fail()
    return {'commit': match.group(1).decode('ascii'), 'tree': match.group(2).decode('ascii')}


def git(repo, *arguments, safe=None):
    """Run one sanitized, read-mostly git command; ``safe`` lists trusted directories."""
    environment = {'PATH': '/usr/bin:/bin', 'LC_ALL': 'C', 'GIT_CONFIG_NOSYSTEM': '1',
                   'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_TERMINAL_PROMPT': '0', 'HOME': os.devnull}
    prefix = [GIT if os.path.exists(GIT) else 'git', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + os.devnull]
    for directory in ((repo,) if safe is None else safe):
        # The checkout belongs to the builder, not to the invoking uid.
        prefix += ['-c', 'safe.directory=' + str(directory)]
    result = subprocess.run(prefix + ['-C', str(repo), *arguments], stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120,
                            check=False, env=environment)
    if result.returncode != 0:
        _fail()
    return result.stdout


def tree_is_clean(repo):
    """No modified tracked file and no untracked, non-ignored file."""
    return git(repo, 'status', '--porcelain=v1', '--untracked-files=all', '-z') == b''


def source_state(repo, *, require_clean=True):
    """Derive {'commit','tree'} for HEAD of ``repo``; refuse a dirty tree."""
    if require_clean and not tree_is_clean(repo):
        _fail()
    commit = git(repo, 'rev-parse', '--verify', 'HEAD^{commit}').decode('ascii').strip()
    tree = git(repo, 'rev-parse', '--verify', 'HEAD^{tree}').decode('ascii').strip()
    render(commit, tree)  # format check
    return {'commit': commit, 'tree': tree}
