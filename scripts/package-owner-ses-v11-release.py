#!/usr/bin/python3
"""Build the policy 11 v11 owner SES sender file bundle (lab only, never installed by a catalog).

The bundle holds exactly the eight files the v11 release verifier pins, at
the pinned modes, plus a manifest whose ``sources`` map is what that verifier reads.
The list of files and modes is read from the verifier class itself, so the two cannot
drift. Output is deterministic: same inputs, byte-identical tree (no timestamps, no
owners, fixed modes). Inputs are a flat staging directory that must hold exactly those
eight files, named like their installed names; a missing, extra, symlinked or
non-regular entry refuses the build. Nothing here runs a process or touches a host path.

Usage: package-owner-ses-v11-release.py --repo CHECKOUT --output NEW_DIR
"""
import ctypes
import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile

SCRIPTS = Path(__file__).resolve().parent
PROTOCOL = 'POSTA_OWNER_SES_V11_BUNDLE_V1'
MANIFEST = 'manifest.json'
FILES = 'files'
LIMIT = 1024 * 1024
# The one installed name that differs from its name in the checkout.
CHECKOUT_NAMES = {'posta-intake-coordinator-openat.py': 'posta_intake_coordinator_openat.py'}


class PackageError(RuntimeError):
    pass


def _require(condition):
    if not condition:
        raise PackageError('refused')


def _load_verifier():
    spec = importlib.util.spec_from_file_location('posta_owner_ses_v11_bundle_verifier',
                                                  SCRIPTS / 'posta_supervisor_release_v2.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.SupervisedOwnerSesV11ReleaseVerifier


def pins():
    """The pinned (installed path, mode) list, read from the verifier."""
    value = tuple(_load_verifier().helper_pins)
    _require(len(value) == 8 and len({path for path, _ in value}) == 8)
    return value


def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')


def read_regular(path):
    """Read one regular, non-symlink file without following links."""
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        info = os.fstat(descriptor)
        _require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and 0 < info.st_size <= LIMIT)
        raw = os.read(descriptor, info.st_size + 1)
        _require(len(raw) == info.st_size)
        return raw
    finally:
        os.close(descriptor)


def collect_inputs(repo, staging):
    """Copy the eight checkout files into an empty staging directory under their installed names."""
    repo, staging = Path(repo), Path(staging)
    _require(staging.is_dir() and not staging.is_symlink() and not os.listdir(staging))
    for path, _mode in pins():
        name = path.rsplit('/', 1)[1]
        (staging / name).write_bytes(read_regular(repo / 'scripts' / CHECKOUT_NAMES.get(name, name)))
    return staging


def _read_inputs(inputs):
    inputs = Path(inputs)
    info = os.lstat(inputs)
    _require(stat.S_ISDIR(info.st_mode))
    expected = {path.rsplit('/', 1)[1]: path for path, _ in pins()}
    _require(len(expected) == 8 and set(os.listdir(inputs)) == set(expected))
    return {expected[name]: read_regular(inputs / name) for name in expected}


def manifest_for(contents):
    modes = dict(pins())
    _require(set(contents) == set(modes))
    return {
        'protocol': PROTOCOL,
        'files': [{'mode': format(modes[path], '04o'), 'path': path, 'sha256': hashlib.sha256(raw).hexdigest(),
                   'size': len(raw)} for path, raw in sorted(contents.items())],
        'sources': {path: hashlib.sha256(raw).hexdigest() for path, raw in sorted(contents.items())},
    }


def _rename_noreplace(source, destination):
    """Move a directory to a name that does not exist. Linux: renameat2(RENAME_NOREPLACE). Elsewhere: mkdir
    (atomic, fails if the name exists) then rename over our own empty directory."""
    renameat2 = getattr(ctypes.CDLL(None, use_errno=True), 'renameat2', None) if sys.platform.startswith('linux') else None
    if renameat2 is not None:
        if renameat2(-100, os.fsencode(source), -100, os.fsencode(destination), 1) == 0:
            return
        error = ctypes.get_errno()
        if error not in (errno.ENOSYS, errno.EINVAL):  # anything else, EEXIST included, is a real refusal
            raise OSError(error, os.strerror(error))
    os.mkdir(destination, 0o755)
    try:
        os.rename(source, destination)
    except BaseException:
        os.rmdir(destination)
        raise


def build_bundle(inputs, output):
    """Write the bundle to a new directory; the directory is removed again if anything fails."""
    contents = _read_inputs(inputs)
    modes = dict(pins())
    output = Path(output)
    _require(not os.path.lexists(output))
    parent = output.parent
    _require(parent.is_dir() and not parent.is_symlink())
    work = Path(tempfile.mkdtemp(prefix='.v11-bundle-', dir=parent))
    try:
        for path, raw in contents.items():
            target = work / FILES / path.lstrip('/')
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(raw)
            os.chmod(target, modes[path])
        manifest_raw = canonical(manifest_for(contents))
        (work / MANIFEST).write_bytes(manifest_raw)
        os.chmod(work / MANIFEST, 0o444)
        for directory in sorted((item for item in work.rglob('*') if item.is_dir()), reverse=True):
            os.chmod(directory, 0o755)
        os.chmod(work, 0o755)
        _rename_noreplace(work, output)
    except BaseException:
        shutil.rmtree(work, ignore_errors=True)
        raise
    return hashlib.sha256(manifest_raw).hexdigest()


def main(argv):
    _require(len(argv) == 5 and argv[1] == '--repo' and argv[3] == '--output')
    with tempfile.TemporaryDirectory(prefix='v11-inputs-') as staging:
        collect_inputs(argv[2], staging)
        return build_bundle(staging, argv[4])


if __name__ == '__main__':
    try:
        print(main(sys.argv))
    except BaseException:
        sys.exit(1)
