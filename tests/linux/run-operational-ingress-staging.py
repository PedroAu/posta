"""Real socketpair/process fixture, no service/peer-attestation claim."""
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import sys

CHILD = Path(sys.argv[1]) if len(sys.argv) == 2 else Path(__file__).resolve().parents[1] / 'helpers/operational-ingress-staging-child.mjs'
ENV = {**os.environ, 'NODE_ENV': 'test'}


def start(stream, role):
    stream.setblocking(False)
    os.dup2(stream.fileno(), 32, inheritable=True)
    try:
        return subprocess.Popen(['node', str(CHILD), role], pass_fds=(32,), env=ENV,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    finally:
        os.close(32)


def wait(process):
    try:
        stdout, stderr = process.communicate(timeout=15)
    except BaseException:
        process.kill(); process.communicate(); raise
    if process.returncode != 0:
        raise RuntimeError('fixture child failed: ' + stderr[-1500:])
    return json.loads(stdout)


def frame(op, **fields):
    return dict(protocol='POSTA_OPERATIONAL_INGRESS_V1', op=op, requestId='a' * 32, **fields)


def send(stream, value):
    stream.sendall((json.dumps(value,sort_keys=True,separators=(',',':'))+'\n').encode())


def receive(stream):
    raw = b''
    while not raw.endswith(b'\n'):
        part = stream.recv(24577)
        if not part:
            raise RuntimeError('unexpected EOF')
        raw += part
    return json.loads(raw)


def main():
    left,right=socket.socketpair()
    children=[]
    try:
        children=[start(left,'coordinator'),start(right,'receiver')]
    finally:
        left.close();right.close()
    positive=[wait(process) for process in children]
    assert all(value['count']==2 for value in positive)
    negatives=[]
    for mode in ['oversize','kind','duplicate','missing','offset','digest','disconnect','oversized-chunk','timeout']:
        left,right=socket.socketpair()
        child=start(left,'negative');left.close();right.settimeout(8)
        try:
            begin=frame('begin',kind='sns',totalBytes=1,digest=hashlib.sha256(b'a').hexdigest())
            if mode=='oversize':begin['totalBytes']=2097153
            if mode=='kind':begin['kind']='ses-feedback-trusted'
            send(right,begin)
            if mode not in ['oversize','kind']:
                assert receive(right)['nextOffset']==0
                if mode=='disconnect':right.close()
                elif mode=='timeout':pass
                elif mode=='missing':send(right,frame('end'))
                else:
                    data='Yg' if mode=='digest' else 'YQ'
                    send(right,frame('chunk',offset=1 if mode=='offset' else 0,data='YQ'*12000 if mode=='oversized-chunk' else data))
                    if mode not in ['offset','oversized-chunk']:
                        assert receive(right)['nextOffset']==1
                        if mode=='duplicate':send(right,frame('chunk',offset=0,data=data))
                        else:send(right,frame('end'))
            result=wait(child);assert result['count']==1
            negatives.append(mode)
        finally:
            right.close()
            if child.poll() is None:child.kill();child.communicate()
    print(json.dumps(dict(protocol='POSTA_INGRESS_STAGING_LOCAL_PROOF_V1',positive=positive,negativeCases=negatives,
                         realUnixSocketpair=True,separateProcesses=True,bodyCleared=True,peerIdentityAuthenticated=False,
                         systemd=False,persistence=False,ack=False,send=False)))


if __name__=='__main__':main()
