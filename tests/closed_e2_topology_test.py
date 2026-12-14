"""Exercise the selected Node transport on literal descriptors, without a database."""
from contextlib import ExitStack
import hashlib
import hmac
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
ENTRY = """
import {adoptClosedTopology,consumeClosedTopology} from './scripts/posta-closed-e2-topology.mjs';
import assert from 'node:assert/strict';
import {fstatSync,readSync,writeSync} from 'node:fs';
let mark;
try { mark = await adoptClosedTopology(); }
catch (error) {
  assert.equal(error.message, 'CLOSED E2 topology unavailable');
  assert.throws(() => fstatSync(6), {code:'EBADF'});
}
assert.throws(() => fstatSync(23), {code:'EBADF'});
await assert.rejects(adoptClosedTopology(), /topology unavailable/);
assert.throws(() => consumeClosedTopology({...mark}), /topology unavailable/);
if (process.env.TOPOLOGY_UNLOCK === '1') {
  assert.ok(mark);
  writeSync(7, Buffer.from('M'));
  assert.equal(readSync(7, Buffer.alloc(1), 0, 1, null), 1);
  assert.throws(() => consumeClosedTopology(mark), /topology unavailable/);
  assert.throws(() => consumeClosedTopology(mark), /topology unavailable/);
  mark = undefined;
} else if (mark) {
  consumeClosedTopology(mark);
  assert.throws(() => consumeClosedTopology(mark), /topology unavailable/);
}
console.log(mark ? 'consumed' : 'refused');
"""
LAUNCH = """
import fcntl,os,sys
target = [4,6,7,9,23,24]
sources = [fcntl.fcntl(int(fd),fcntl.F_DUPFD_CLOEXEC,64) for fd in sys.argv[1:7]]
for source,fd in zip(sources,target):
    os.dup2(source,fd)
if os.environ.get('TOPOLOGY_NO_LOCK') != '1':
    fcntl.flock(24,fcntl.LOCK_EX | fcntl.LOCK_NB)
os.environ['SYSTEMD_EXEC_PID']=str(os.getpid())
os.execvp('node',['node','--input-type=module','-e',sys.argv[7]])
"""


@unittest.skipUnless(sys.platform == 'linux', 'Linux fixture descriptors')
class ClosedTopologyTest(unittest.TestCase):
    def exercise(self, scenario):
        with ExitStack() as stack:
            node, peer = socket.socketpair()
            domain, other = socket.socketpair()
            for endpoint in (node, peer, domain, other):
                stack.enter_context(endpoint)
            node.setblocking(False)
            domain.setblocking(scenario == 'unlock-before-consume')
            other.settimeout(4)
            peer.settimeout(4)
            file = stack.enter_context(open(__file__, 'rb'))
            directory = stack.enter_context(tempfile.TemporaryDirectory())
            lease = Path(directory) / 'lease'
            lease.touch(mode=0o600)
            custody = stack.enter_context(lease.open('r+b' if scenario == 'writable' else 'rb'))
            key = os.urandom(32)
            pipe, writer = os.pipe()
            stack.callback(os.close, pipe)
            with os.fdopen(writer, 'wb') as handoff:
                handoff.write(key + (b'x' if scenario == 'excess' else b''))
            ino = str(os.fstat(node.fileno()).st_ino)
            descriptors = [file.fileno(), node.fileno(), domain.fileno(), file.fileno(), pipe, custody.fileno()]
            if scenario == 'wrong-file':
                descriptors[-1] = file.fileno()
            if scenario == 'swap-domain':
                descriptors[1], descriptors[2] = descriptors[2], descriptors[1]
            if scenario == 'swap-source':
                descriptors[1], descriptors[3] = descriptors[3], descriptors[1]
            if scenario == 'dead':
                peer.close()
            env = dict(PATH=os.environ['PATH'], POSTA_INTAKE_ROLE='coordinator',
                       TOPOLOGY_UNLOCK=str(int(scenario == 'unlock-before-consume')),
                       TOPOLOGY_NO_LOCK=str(int(scenario in ('no-lock', 'wrong-file'))),
                       POSTA_CLOSED_E2_FD6_INO=ino, POSTA_CLOSED_E2_PAIR_SHA256='a'*64,
                       POSTA_CLOSED_E2_FD6_GENERATION='b'*64, INVOCATION_ID='c'*32,
                       POSTA_CLOSED_E2_FD6_MANIFEST='d'*64, POSTA_CLOSED_E2_FD6_PARENT_STARTTIME='50',
                       POSTA_CLOSED_E2_FD6_PEER_PID=str(os.getpid()), POSTA_CLOSED_E2_FD6_PEER_STARTTIME='51')
            child = stack.enter_context(subprocess.Popen(
                [sys.executable, '-I', '-c', LAUNCH, *map(str, descriptors), ENTRY],
                pass_fds=tuple(set(descriptors)), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                cwd=ROOT, env=env, text=True))
            stack.callback(child.kill)
            node.close()
            if scenario not in ('swap-domain', 'swap-source', 'dead', 'excess', 'wrong-file', 'no-lock', 'writable'):
                frame = peer.recv(68, socket.MSG_WAITALL)
                self.assertEqual(frame[:4], b'P6Q1')
                parts = ['POSTA_CLOSED_E2_TOPOLOGY_V2', 'a'*64, 'b'*64, 'c'*32, 'd'*64,
                         str(child.pid), '50', str(os.getpid()), '51', ino,
                         str(lease.stat().st_dev), str(lease.stat().st_ino)]
                def mac(prefix):
                    return hmac.new(key, prefix + ':'.join(parts).encode() + frame[4:36], hashlib.sha256).digest()
                self.assertTrue(hmac.compare_digest(frame[36:], mac(b'P6Q1')))
                if scenario in ('pair', 'generation', 'manifest', 'pid', 'peer', 'custody'):
                    index = {'pair': 1, 'generation': 2, 'manifest': 4, 'pid': 5, 'peer': 7, 'custody': 11}[scenario]
                    parts[index] = (str(int(parts[index]) + 1) if index in (5, 7, 11) else '0' * len(parts[index]))
                response = b'P6R1' + mac(b'P6R1')
                if scenario == 'late':
                    time.sleep(2.15)
                    with self.assertRaises(BrokenPipeError):
                        peer.sendall(response)
                elif scenario == 'copy':
                    peer.sendall(frame[:36])
                elif scenario == 'replay':
                    peer.sendall(self.previous_reply)
                elif scenario == 'fragment':
                    self.previous_reply = response
                    peer.sendall(response[:5])
                    time.sleep(.025)
                    peer.sendall(response[5:])
                else:
                    peer.sendall(response * (2 if scenario == 'twice' else 1))
                if scenario == 'unlock-before-consume':
                    import fcntl
                    self.assertEqual(other.recv(1), b'M')
                    fcntl.flock(custody, fcntl.LOCK_UN)
                    other.sendall(b'U')
            out, err = child.communicate(timeout=5)
            self.assertEqual(child.returncode, 0, err)
            self.assertEqual(out.strip(), 'consumed' if scenario == 'fragment' else 'refused')

    def test_one_shot_identity_and_refusals(self):
        for case in ('fragment', 'replay', 'pair', 'generation', 'manifest', 'pid', 'peer', 'copy', 'twice',
                     'excess', 'swap-domain', 'swap-source', 'dead', 'late', 'custody', 'wrong-file',
                     'no-lock', 'writable', 'unlock-before-consume'):
            with self.subTest(case=case):
                self.exercise(case)
