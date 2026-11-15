#!/usr/bin/env python3
"""Disposable systemd VM: actual experimental Node child, synthetic only."""
import grp
import importlib.util
import json
import os
from pathlib import Path
import pwd
import select
import shutil
import socket
import subprocess
import sys
import time
import uuid

assert sys.platform == 'linux' and os.geteuid() == 0
assert Path('/run/posta-generation-fixture-only').read_text().strip() == 'disposable-generation-vm'
assert subprocess.run(['/usr/bin/systemd-detect-virt', '--vm'], capture_output=True).returncode == 0


def inside(base, unit, generation):
    module_path = Path(base) / 'scripts/posta_experimental_generation.py'
    spec = importlib.util.spec_from_file_location('experimental_generation', module_path)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    invocation = os.environ['INVOCATION_ID']
    marker = Path(base) / 'generation.dirty'
    fd = os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        os.write(fd, json.dumps({'generation': generation, 'invocation': invocation, 'dirty': True}).encode())
        os.fsync(fd)
    finally: os.close(fd)
    directory = os.open(base, os.O_RDONLY | os.O_DIRECTORY); os.fsync(directory); os.close(directory)
    group = Path('/sys/fs/cgroup/system.slice') / unit / 'posta-generation'
    group.mkdir(mode=0o700)
    uid = pwd.getpwnam('nobody').pw_uid; gid = grp.getgrnam('nogroup').gr_gid
    scratch = Path(base) / 'scratch'; scratch.mkdir(); os.chown(scratch, uid, gid); scratch.chmod(0o700)
    parent, child = socket.socketpair()
    proc = None
    try:
        proc = module.SyntheticGeneration(unit=unit, generation=generation, group=group, marker=marker,
            uid=uid, gid=gid, node='/opt/posta-lab/node',
            entry=Path(base) / 'tests/helpers/supervised-coordinator-child.mjs', gate=Path(base) / 'scripts/posta_generation_child_gate.py', scratch=scratch, channel=child)
        child.close(); proc.release(lambda: False); parent.settimeout(10)
        line = parent.makefile('rb').readline()
        assert json.loads(line) == {'event': 'fixture-poll'}
        assert proc.check() == {'observed': True, 'admission': False, 'ack': False}
        # The inherited socketpair identifies its creator, so ask the child
        # to establish a fresh Unix connection after exec. Parent directory is
        # root-owned and not writable by the child; remove only our inode.
        peer_path = Path(base) / 'peer.sock'
        assert not peer_path.exists()
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        peer_inode = None
        try:
            listener.bind(str(peer_path)); os.chmod(peer_path, 0o666); listener.listen(1)
            peer_inode = peer_path.lstat()
            if os.environ.get('FIXTURE_PEER_FOREIGN') == '1':
                def drop(): os.setgroups([]); os.setgid(gid); os.setuid(uid)
                foreign = subprocess.Popen(['/usr/bin/python3', '-c', 'import socket,sys,time; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); time.sleep(10)', str(peer_path)], preexec_fn=drop,
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                try:
                    try: proc.authenticate_child_connection(listener); raise AssertionError('foreign peer accepted')
                    except RuntimeError: pass
                    assert proc.proc.poll() is not None
                    print(json.dumps({'foreign_peer_rejected': True, 'admission': False, 'ack': False}), flush=True)
                finally:
                    if foreign.poll() is None: foreign.terminate()
                    foreign.wait(timeout=5)
                return
            else:
                parent.sendall((json.dumps({'event': 'fixture-peer-probe', 'path': str(peer_path)}) + '\n').encode())
                assert proc.authenticate_child_connection(listener) == {'authenticated': True, 'admission': False, 'ack': False}
        finally:
            listener.close()
            if peer_inode is not None:
                current = peer_path.lstat()
                assert (current.st_dev, current.st_ino) == (peer_inode.st_dev, peer_inode.st_ino)
                peer_path.unlink()
        print(json.dumps({'child': proc.proc.pid, 'generation': generation, 'observed': True}), flush=True)
        # Poll both supervisor control and child identity. No readiness is sent.
        while True:
            if select.select([sys.stdin], [], [], .1)[0]:
                command = sys.stdin.readline().strip()
                if command == 'stop':
                    result = proc.stop(); assert result == {'stopped': True, 'admission': False, 'ack': False}
                    print(json.dumps(result), flush=True); break
                if command == 'unexpected-subgroup':
                    nested = group / 'unexpected'; nested.mkdir()
                    try:
                        try: proc.check(); raise AssertionError('unexpected subgroup accepted')
                        except RuntimeError: pass
                    finally: nested.rmdir()
                    print(json.dumps({'unexpected_subgroup_detected': True, 'admission': False, 'ack': False}), flush=True); break
                if command == 'extra-child':
                    def enter(): (group / 'cgroup.procs').write_text('0')
                    extra = subprocess.Popen(['/usr/bin/sleep', '60'], preexec_fn=enter,
                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    try:
                        try: proc.check(); raise AssertionError('unexpected member accepted')
                        except RuntimeError: pass
                        extra.wait(timeout=5)
                        assert extra.returncode != 0
                    finally:
                        if extra.poll() is None: extra.kill(); extra.wait(timeout=5)
                    print(json.dumps({'unexpected_member_detected': True, 'admission': False, 'ack': False}), flush=True); break
                if command == 'tamper-marker':
                    marker.chmod(0o644)
                    try: proc.check(); raise AssertionError('unprotected marker accepted')
                    except RuntimeError: pass
                    print(json.dumps({'marker_change_detected': True, 'admission': False, 'ack': False}), flush=True); break
                if command == 'suspend-child':
                    proc.proc.send_signal(__import__('signal').SIGSTOP)
                    deadline = time.monotonic() + 5
                    while not Path('/proc', str(proc.proc.pid), 'status').read_text().split('State:', 1)[1].lstrip().startswith('T'):
                        assert time.monotonic() < deadline; time.sleep(.01)
                    try: proc.check(); raise AssertionError('suspended child accepted')
                    except RuntimeError: pass
                    print(json.dumps({'suspension_detected': True, 'admission': False, 'ack': False}), flush=True); break
                if command == 'kill-child':
                    proc.proc.kill(); proc.proc.wait(timeout=5)
                    try: proc.check(); raise AssertionError('dead child accepted')
                    except RuntimeError: pass
                    print(json.dumps({'child_loss_detected': True, 'admission': False, 'ack': False}), flush=True); break
                raise RuntimeError('bad control')
            proc.check()
        assert marker.exists() and not (group / 'cgroup.procs').read_text().strip()
    finally:
        parent.close(); child.close()
        if proc is not None: proc._abort()
        group.rmdir()


def outer():
    generation = uuid.uuid4().hex
    unit = 'posta-generation-fixture-' + generation + '.service'
    base = Path('/tmp/posta-generation-fixture-' + generation)
    assert not base.exists(); base.mkdir(mode=0o755)
    job = None
    try:
        subprocess.run(['/usr/bin/tar', '--warning=no-unknown-keyword', '-xf', '/tmp/posta-generation-fixture.tar', '-C', str(base)], check=True)
        os.symlink('/opt/posta-lab/node_modules', base / 'node_modules')
        mode = os.environ.get('FIXTURE_COMMAND', 'stop')
        args = ['/usr/bin/systemd-run', '--quiet', '--wait', '--pipe', '--collect', '--unit', unit,
            '--property=Type=exec', '--property=Delegate=yes', '--property=KillMode=control-group',
            '--property=Restart=no', '--property=NoNewPrivileges=yes', '--setenv=NODE_ENV=test',
            '--setenv=FIXTURE_PEER_FOREIGN=' + ('1' if mode == 'foreign-peer' else '0'),
            '/usr/bin/python3', '-I', '-B', str(Path(base) / 'tests/linux/verify-experimental-generation.py'),
            '--inside', str(base), unit, generation]
        job = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        assert select.select([job.stdout], [], [], 25)[0], 'supervisor startup timeout'
        first = json.loads(job.stdout.readline())
        if mode == 'foreign-peer':
            assert first == {'foreign_peer_rejected': True, 'admission': False, 'ack': False}
            job.wait(timeout=15); assert job.returncode == 0
            print(json.dumps(first), flush=True)
            return
        assert first['observed'] is True and first['generation'] == generation and first['child'] > 1
        if mode == 'systemd-stop':
            # No custom SIGTERM handler is installed in the fixture: systemd
            # kills the unit's cgroup. This is not a graceful drain proof.
            subprocess.run(['/usr/bin/systemctl', 'stop', unit], check=True, timeout=15)
            job.wait(timeout=15)
            deadline = time.monotonic() + 10
            while Path('/proc', str(first['child'])).exists() and time.monotonic() < deadline: time.sleep(.05)
            assert not Path('/proc', str(first['child'])).exists()
            result = {'systemd_stop_child_gone': True, 'graceful_drain_proven': False, 'admission': False, 'ack': False}
        else:
            job.stdin.write(mode + '\n'); job.stdin.flush()
            assert select.select([job.stdout], [], [], 25)[0], 'supervisor shutdown timeout'
            result = json.loads(job.stdout.readline())
            assert result.get('admission') is False and result.get('ack') is False
            assert job.wait(timeout=15) == 0, job.stderr.read()
        assert (base / 'generation.dirty').exists()
        print(json.dumps(result))
    finally:
        subprocess.run(['/usr/bin/systemctl', 'stop', unit], check=False, capture_output=True)
        if job and job.poll() is None: job.kill(); job.wait(timeout=5)
        shutil.rmtree(base)


if len(sys.argv) == 5 and sys.argv[1] == '--inside': inside(*sys.argv[2:])
elif len(sys.argv) == 1: outer()
else: raise RuntimeError('fixture unavailable')
