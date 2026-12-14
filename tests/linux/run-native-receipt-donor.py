"""Pass a sealed root donor to an unprivileged synthetic F1a coordinator."""
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import tempfile


def main():
    cases = ('live', 'denied', 'genesis-mismatch', 'authority-exit')
    if (os.getuid() or not Path('/.dockerenv').is_file()
            or any(int(p.read_text(), 16) & 1 for p in Path('/sys/class/net').glob('*/flags') if p.parent.name != 'lo')
            or not set(sys.argv[1:]) <= set(cases)):
        raise ValueError('isolated donor required')
    args = ['node', '--test', '--test-isolation=none']
    test = 'tests/main-checkpoint-receipt-migration-materializer.test.mjs'
    read, write = os.pipe()
    with os.fdopen(read, 'rb') as pipe, subprocess.Popen(
        [*args, '--test-name-pattern=^projects the genuine offline', test],
        stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, pass_fds=(write,),
        env=dict(os.environ, POSTA_TEST_ROOT_0018_FD=str(write))) as donor:
        os.close(write)
        try:
            if not select.select([pipe], [], [], 40)[0]:
                raise RuntimeError('donor timeout')
            record = pipe.readline(32769)
            pin = json.loads(record)['donor']
            with tempfile.TemporaryDirectory() as scratch, os.fdopen(
                    os.open(pin['path'], os.O_RDONLY | os.O_NOFOLLOW), 'rb') as source:
                info = os.fstat(source.fileno())
                if (str(info.st_dev), str(info.st_ino), info.st_mode, info.st_uid, info.st_nlink) != (
                        pin['dev'], pin['ino'], 0o100444, 0, 1):
                    raise ValueError('donor changed')
                path = Path(scratch) / 'donor.json'
                path.write_bytes(record)
                path.chmod(0o400)
                for mode in sys.argv[1:] or cases:
                    with path.open('rb') as config:
                        env = dict(os.environ, POSTA_NATIVE_F1A_TEST='1',
                                   POSTA_TEST_SERVICE_0018_SOURCE_FD=str(source.fileno()),
                                   POSTA_TEST_SERVICE_0018_CONFIG_FD=str(config.fileno()))
                        subprocess.run(['setpriv', '--reuid=23101', '--regid=23101', '--clear-groups',
                                        '--no-new-privs', *args, '--test-name-pattern=^native F1a publication: '+mode+'$', test],
                                       env=env, pass_fds=(source.fileno(), config.fileno()), check=True, timeout=90)
            donor.stdin.write(b'\n')
            donor.stdin.close()
            if donor.wait(timeout=15):
                raise RuntimeError('donor recheck failed')
        finally:
            if donor.poll() is None:
                donor.kill()


if __name__ == '__main__':
    main()
