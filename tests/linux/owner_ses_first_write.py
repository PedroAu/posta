"""Run the real JS sender runtime with local Unix endpoints and no SDK network."""
import hashlib
import hmac
import json
import os
import signal
import socket
import subprocess
import sys
from uuid import uuid4


def encode(value):
    return json.dumps(value, separators=(',', ':')).encode()


def run(node, helper, scenario):
    assert os.environ['NODE_ENV'] == 'test'
    job, attempt = str(uuid4()), str(uuid4())
    proof, peer = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    output, writer = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    with proof, peer, output, writer:
        proof.settimeout(6)
        output.settimeout(6)
        peer.setblocking(False)
        writer.setblocking(False)
        fds = (peer.fileno(), writer.fileno())
        child = subprocess.Popen(
            [node, helper, scenario, *(str(fd) for fd in fds), job, attempt],
            pass_fds=fds, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        try:
            peer.close()
            writer.close()
            challenge_bytes = proof.recv(2048)
            if scenario == 'unconfigured':
                assert not challenge_bytes
            else:
                if not challenge_bytes:
                    _, stderr = child.communicate(timeout=6)
                    raise AssertionError(('first-write challenge missing', stderr.decode()))
                released = json.loads(challenge_bytes)
                observation = {
                    'installationId': 'fixture', 'generationId': 'generation', 'epochId': 'epoch',
                    'attemptId': attempt, 'jobId': job, 'nonce': released['nonce'],
                    'requestSha256': released['requestSha256'], 'head': '7' * 64,
                }
                assert observation == released
                assert len(bytes.fromhex(observation['nonce'])) == len(bytes.fromhex(observation['requestSha256'])) == 32
                if scenario != 'lost-before-proof':
                    observation.update(coverage='unknown' if scenario == 'unknown' else 'complete',
                                       pending=scenario == 'pending', veto=scenario == 'veto')
                    if scenario == 'wrong-head':
                        observation['head'] = '8' * 64
                    if scenario == 'wrong-attempt':
                        observation['attemptId'] = str(uuid4())
                    signature = hmac.digest(b'\x2a' * 32, encode(observation), 'sha256').hex()
                    response = encode(dict(observation, mac='0' * 64 if scenario == 'bad-proof' else signature))
                    if scenario == 'lost-after-proof':
                        child.send_signal(signal.SIGSTOP)
                        pid, transition = os.waitpid(child.pid, os.WUNTRACED)
                        assert pid == child.pid and os.WIFSTOPPED(transition)
                    assert proof.send(response) == len(response)
                if scenario in ('lost-before-proof', 'lost-after-proof'):
                    proof.close()
                    if scenario == 'lost-after-proof':
                        child.send_signal(signal.SIGCONT)
            received = output.recv(16385)
            if scenario == 'complete':
                assert hashlib.sha256(received).hexdigest() == observation['requestSha256']
                assert received.startswith(b'POST /v2/email/outbound-emails HTTP/1.1\r\n')
                assert b'x-amz-security-token: syntheticOnly\r\n' in received
                assert not output.recv(1)
            else:
                assert not received
            stdout, stderr = child.communicate(timeout=6)
            assert child.returncode == 0, stderr.decode()
            assert not stdout and not stderr
        finally:
            if child.poll() is None:
                child.kill()
                child.communicate(timeout=6)


if __name__ == '__main__':
    run(*sys.argv[1:])
