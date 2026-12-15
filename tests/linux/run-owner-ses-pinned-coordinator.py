#!/usr/bin/env python3
"""Run the systemd owner SES fixture with a pinned coordinator endpoint."""
import importlib.util
import os
from pathlib import Path
import sys


HERE = Path(__file__).resolve()
SPEC = importlib.util.spec_from_file_location('owner_ses_systemd', HERE.with_name('run-owner-ses-systemd.py'))
SYSTEMD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SYSTEMD)
FIXTURE = SYSTEMD.FIXTURE
SYSTEMD_EXERCISE = SYSTEMD.exercise
CANDIDATE = 'posta_owner_ses_coordinator_peer.py'
CANDIDATE_PIN = 'posta-owner-ses-coordinator-peer-sha256'
CANDIDATE_PIN_SOURCE = FIXTURE.LIBEXEC / CANDIDATE_PIN
PIN_NEGATIVE = 'POSTA_OWNER_SES_BAD_COORDINATOR_PIN'
ACCEPTED = 'coordinator accepted pinned owner SES FD34 with public configuration only'
REJECTED = 'coordinator refused owner SES FD34 with the mismatched helper pin'


def prepare():
    prepare_release = FIXTURE.prepare_release
    negative = os.environ.get(PIN_NEGATIVE) == '1'
    helper_pin_source = (FIXTURE.LIBEXEC / 'fixture-owner-ses-bad-coordinator-sha256' if negative
                         else SYSTEMD.SOURCE_CREDENTIALS / 'posta-owner-ses-peer-sha256')

    def prepare_pinned_release():
        selection = prepare_release()
        raw = (FIXTURE.ROOT / 'scripts' / CANDIDATE).read_bytes()
        FIXTURE.write(FIXTURE.LIBEXEC / CANDIDATE, raw, 0o444)
        FIXTURE.write(CANDIDATE_PIN_SOURCE, (FIXTURE.digest(raw) + '\n').encode(), 0o444)
        if negative:
            FIXTURE.write(helper_pin_source, b'0' * 64 + b'\n', 0o444)
        return selection

    FIXTURE.prepare_release = prepare_pinned_release
    existing = f'WorkingDirectory=/posta\nExecStart=/usr/bin/python3 -I -B /posta/tests/linux/{SYSTEMD.HERE.name}'
    FIXTURE.require(SYSTEMD.COORDINATOR_UNIT.count(existing) == 1, 'coordinator fixture unit changed')
    new_credentials = ''.join(f'LoadCredential={name}:{source}\n' for name, source in (
        ('posta-intake-peer-sha256', SYSTEMD.SOURCE_CREDENTIALS / 'posta-intake-peer-sha256'),
        ('posta-owner-ses-peer-sha256', helper_pin_source),
        ('posta-coordinator-launcher-sha256', SYSTEMD.SOURCE_CREDENTIALS / 'posta-coordinator-launcher-sha256'),
        (CANDIDATE_PIN, CANDIDATE_PIN_SOURCE)))
    SYSTEMD.COORDINATOR_UNIT = SYSTEMD.COORDINATOR_UNIT.replace(
        existing, new_credentials + f'WorkingDirectory=/posta\nExecStart=/usr/bin/python3 -I -B /posta/tests/linux/{HERE.name}')
    if negative:
        SYSTEMD.COORDINATOR_UNIT += f'Environment={PIN_NEGATIVE}=1\n'
    SYSTEMD.prepare()


def coordinator():
    FIXTURE.require(Path('/.dockerenv').is_file()
                    and Path('/proc/1/comm').read_text().strip() == 'systemd'
                    and os.getresuid() == (FIXTURE.COORDINATOR_UID,) * 3,
                    'requires the isolated systemd coordinator')
    cdir = Path('/run/credentials') / FIXTURE.COORDINATOR
    try:
        with cdir.with_name(FIXTURE.SENDER).joinpath('posta-owner-ses-credentials').open('rb'):
            raise RuntimeError('coordinator can access sender credential')
    except (FileNotFoundError, PermissionError):
        pass
    loader = FIXTURE.module(FIXTURE.LIBEXEC / 'posta-owner-ses-openat.py')
    directory_fd = os.open(cdir, loader.DIR_FLAGS)
    try:
        base, _ = loader._load_pinned(str(FIXTURE.LIBEXEC / 'posta-intake-coordinator-openat.py'), 0o555,
            loader._credential_digest(directory_fd, 'posta-coordinator-launcher-sha256'), 'coordinator_base')
        candidate, _ = loader._load_pinned(str(FIXTURE.LIBEXEC / CANDIDATE), 0o444,
            loader._credential_digest(directory_fd, CANDIDATE_PIN), 'coordinator_owner_ses')
        try:
            descriptor = candidate.open_owner_ses_channel(base, directory_fd)
        except RuntimeError:
            if os.environ.get(PIN_NEGATIVE) == '1':
                print(REJECTED, flush=True)
            raise
    finally:
        os.close(directory_fd)
    if descriptor == 34:
        os.set_inheritable(34, True)
    else:
        os.dup2(descriptor, 34, inheritable=True)
        os.close(descriptor)
    print(ACCEPTED, flush=True)
    javascript = FIXTURE.fixture_javascript() + "\nwriteSync(1,'\\n'); setInterval(()=>{},1000);"
    node = '/usr/local/bin/node'
    os.execve(node, (node, '--no-addons', '--permission', '--allow-fs-read=/proc/self/fdinfo/34',
        '--allow-fs-read=' + str(cdir), '--allow-fs-read=/posta', '--input-type=module', '--eval', javascript),
        dict(os.environ, SYSTEMD_EXEC_PID=str(os.getpid())))


def run_accepted(name):
    SYSTEMD_EXERCISE(name)
    FIXTURE.require(ACCEPTED in SYSTEMD.journal(name, FIXTURE.COORDINATOR), 'pinned coordinator was not exercised')


def run_rejected(name):
    ready = lambda: SYSTEMD.docker(['exec', name, 'systemctl', 'is-system-running'], check=False).stdout.strip()
    SYSTEMD.wait_for(ready, lambda state: state in ('running', 'degraded'), 'systemd did not become ready')
    SYSTEMD.docker(['exec', name, 'systemctl', 'start', FIXTURE.SENDER], check=False)
    entries = SYSTEMD.wait_for(lambda: SYSTEMD.journal(name, FIXTURE.COORDINATOR),
        lambda entries: REJECTED in entries, 'coordinator did not reject the changed helper pin')
    FIXTURE.require(ACCEPTED not in entries and 'receipt' not in entries, 'unexpected coordinator receipt')
    SYSTEMD.docker(['exec', name, 'systemctl', 'stop', FIXTURE.SENDER])
    FIXTURE.require('send' not in SYSTEMD.journal(name, FIXTURE.SENDER), 'sender used an unpinned channel')
    print('PID 1 systemd test rejected the changed coordinator helper pin before delivery')


def run_systemd(negative):
    SYSTEMD.HERE = HERE
    SYSTEMD.exercise = run_rejected if negative else run_accepted
    if negative:
        docker = SYSTEMD.docker

        def docker_negative(arguments, **options):
            if arguments[0] == 'run':
                arguments = ['run', '--env', PIN_NEGATIVE + '=1', *arguments[1:]]
            return docker(arguments, **options)

        SYSTEMD.docker = docker_negative
    SYSTEMD.outer()


def main():
    if sys.argv[1:] == ['--prepare']:
        prepare()
    elif sys.argv[1:] == ['--coordinator']:
        coordinator()
    elif sys.argv[1:] == ['--audit-sender']:
        SYSTEMD.audit_sender()
    elif sys.argv[1:] in ([], ['--bad-helper-pin']):
        run_systemd(bool(sys.argv[1:]))
    else:
        raise SystemExit(2)


if __name__ == '__main__':
    main()
