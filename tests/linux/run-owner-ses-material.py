"""Offline FD34 proof with temporary test material. Requires a fresh Docker tmpfs."""
import hashlib
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import uuid
from datetime import datetime, timedelta, timezone

CHILD = r"""
import assert from 'node:assert/strict';
import {writeSync} from 'node:fs';
import {loadOwnerSesMaterial} from './server/intake/operational-owner-ses-material.mjs';
import * as fd from './server/intake/operational-owner-ses-channel.mjs';
const material = loadOwnerSesMaterial();
assert.throws(() => loadOwnerSesMaterial());
const {config} = material;
const {ownerEmail, sender, tenantId} = config.diagnostics;
if (process.env.POSTA_INTAKE_ROLE === 'coordinator') {
  assert.deepEqual(Object.keys(material),['config']);
  const channel = fd.loadOwnerSesCoordinatorChannel(config);
  const job = {id:crypto.randomUUID(),tenant:tenantId,campaign:'test',contact:'owner',email:ownerEmail,
    mode:'ses-test',status:'processing',token:'0'.repeat(64),html:'<p>Teste local</p>',
    subject:'[TESTE INTERNO] local',sender:JSON.stringify({name:'Posta',address:sender}),
    reply_to:sender,created:new Date().toISOString()};
  assert.equal(await fd.requestOwnerSesDelivery(channel,job,crypto.randomUUID(),()=>true),'offline-id');
  // This harness has no journal. Crash immediately after validating the receipt.
  writeSync(1,'receipt');
  if (process.env.CRASH_AFTER_RECEIPT === '1') process.kill(process.pid,'SIGKILL');
} else {
  const {runOwnerSesRuntime} = await import('./scripts/owner-ses-runtime.mjs');
  const channel = fd.loadOwnerSesServiceChannel(config);
  const calls = [];
  const stop = new AbortController();
  process.once('SIGTERM',() => stop.abort());
  await runOwnerSesRuntime(channel,material,{
    createSts:()=>({async send(){
      calls.push('sts');
      return {Account:'123456789012',Arn:'arn:aws:sts::123456789012:assumed-role/OwnerTest/fixture',
        $metadata:{httpStatusCode:200}};
    },destroy(){}}),
    createSes:()=>({async send(command){
      writeSync(1,'send');
      calls.push('ses');
      assert.deepEqual(command.input.Destination,{ToAddresses:[ownerEmail]});
      assert.equal(command.input.ConfigurationSetName,'offline');
      return {MessageId:'offline-id',$metadata:{httpStatusCode:200}};
    },destroy(){}}),
  }, stop.signal);
  assert.ok(stop.signal.aborted);
  assert.deepEqual(calls,['sts','ses']);
}
"""

EXEC = """
import os, sys
if os.geteuid() == 0 or os.getegid() == 0:
    raise RuntimeError('unprivileged child required')
if os.environ['POSTA_INTAKE_ROLE'] == 'coordinator' and sys.argv[3] == 'split':
    # Exercise Linux DAC before Node's additional path permissions take effect.
    try:
        handle = os.open('/run/credentials/posta-owner-ses.service/posta-owner-ses-credentials',os.O_RDONLY)
    except PermissionError:
        pass
    else:
        os.close(handle)
        raise RuntimeError('coordinator can open the sender credential')
fd = int(sys.argv[1])
if sys.argv[3] == 'split':
    import importlib.util, json, socket, time, types
    from unittest.mock import patch
    def load(name):
        spec = importlib.util.spec_from_file_location(name,'/posta/scripts/'+name+'.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    peer = load('posta-intake-peer')
    owner = load('posta_owner_ses_peer')
    # The parent supplies synthetic systemd and account records independently
    # of the connection. A socketpair created by root identifies the parent,
    # so the actual peers must connect after dropping privileges.
    records = json.loads(sys.stdin.readline())
    def account(name):
        uid = records[name+'.service'][2]
        return types.SimpleNamespace(pw_uid=uid,pw_gid=uid)
    def service(args,**kwargs):
        unit = args[-1]
        pid, invocation, uid = records[unit]
        return types.SimpleNamespace(stdout='\\n'.join(['ActiveState=active','MainPID='+str(pid),
            'InvocationID='+invocation,'ControlGroup=/system.slice/system-posta.slice/'+unit,'Restart=no']))
    with socket.socket(fileno=fd) as sync:
        sock = socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET,socket.SO_PASSCRED,1)
        sock.settimeout(5)
        sync.settimeout(5)
        address = bytes([0])+records['posta-intake-coordinator.service'][1].encode()
        if os.environ['POSTA_INTAKE_ROLE']=='coordinator':
            with sock as listener:
                listener.bind(address)
                listener.listen(1)
                sync.sendall(b'L')
                sock, _ = listener.accept()
                sock.setsockopt(socket.SOL_SOCKET,socket.SO_PASSCRED,1)
        else:
            if sync.recv(1)!=b'L':
                raise RuntimeError('missing coordinator')
            sock.connect(address)
    with patch.object(owner.pwd,'getpwnam',side_effect=account), patch.object(owner.subprocess,'run',side_effect=service):
        fd = owner.authenticate_connected(peer,sock).detach()
os.dup2(fd,34,inheritable=True)
if fd != 34:
    os.close(fd)
os.environ['SYSTEMD_EXEC_PID'] = str(os.getpid())
os.execvp('node', ['node', '--no-addons', '--permission', '--allow-fs-read=/proc/self/fdinfo/34',
    '--allow-fs-read='+os.environ['CREDENTIALS_DIRECTORY'], '--allow-fs-read=/posta',
    '--allow-fs-read='+os.path.realpath('/posta/node_modules'), '--input-type=module', '--eval', sys.argv[2]])
"""


def main():
    root = Path('/run/credentials')
    flags = set(sys.argv[1:])
    split = '--split-users' in flags
    crash = '--crash-after-receipt' in flags
    if (flags - {'--split-users','--crash-after-receipt'} or len(flags) != len(sys.argv)-1
            or not Path('/.dockerenv').is_file()
            or split != (os.geteuid() == 0) or split != (os.getegid() == 0)
            or not any(line.split()[1:3] == ['/run/credentials', 'tmpfs']
                       for line in Path('/proc/mounts').read_text().splitlines())
            or any(root.iterdir()) or any(
                p.parent.name != 'lo' and int(p.read_text(),16) & 1
                for p in Path('/sys/class/net').glob('*/flags'))
            or Path('/proc/net/route').read_text().splitlines()[1:]):
        raise RuntimeError('requires an empty offline fixture with matching launcher identity')
    topic = 'arn:aws:sns:us-east-2:123456789012:fixture'
    config = dict(protocol='POSTA_OWNER_SES_CONFIG_V1',senderRoleArn='arn:aws:iam::123456789012:role/OwnerTest',
                  diagnostics=dict(protocol='POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2',installationId='test',
                    generationId='local',epochId='epoch',tenantId='tenant',sender='from@example.invalid',
                    region='us-east-2',accountId='123456789012',roleArn='arn:aws:iam::123456789012:role/Observer',
                    identity='example.invalid',configurationSet='offline',topicArn=topic,
                    subscriptionArn=topic+':'+str(uuid.uuid4()),appUrl='https://posta.example.invalid',
                    ownerEmail='owner@example.invalid',sendEnabled=False,testEnabled=True,providerMode='ses'))
    raw = json.dumps(config).encode()
    credentials = dict(accessKeyId='ASIA'+'A'*16, secretAccessKey='A'*40, sessionToken='offlineToken',
                       expiration=(datetime.now(timezone.utc)+timedelta(minutes=2)).strftime('%Y-%m-%dT%H:%M:%SZ'))
    os.umask(0o077)
    children = []
    records = {}
    try:
        left, right = socket.socketpair()
        with left, right:
            for role, name, sock in [('owner-ses','posta-owner-ses.service',left),
                                     ('coordinator','posta-intake-coordinator.service',right)]:
                uid = 24001 if role == 'owner-ses' else 24002
                identity = dict(user=uid, group=uid, extra_groups=[]) if split else {}
                directory = root / name
                directory.mkdir(mode=0o700)
                files = {'posta-owner-ses-config':raw,
                         'posta-owner-ses-config-sha256':(hashlib.sha256(raw).hexdigest()+'\n').encode()}
                if role == 'owner-ses':
                    files['posta-owner-ses-credentials'] = json.dumps(credentials).encode()
                for filename, content in files.items():
                    with (directory / filename).open('xb') as out:
                        out.write(content)
                        os.fchmod(out.fileno(),0o400)
                        if split:
                            os.fchown(out.fileno(),uid,uid)
                if split:
                    os.chown(directory,uid,uid)
                sock.setblocking(False)
                env = dict(NODE_ENV='production', POSTA_INTAKE_ROLE=role, INVOCATION_ID=uuid.uuid4().hex,
                           PATH='/usr/local/bin:/usr/bin:/bin', CREDENTIALS_DIRECTORY=str(directory))
                if role == 'coordinator' and crash:
                    env['CRASH_AFTER_RECEIPT'] = '1'
                children.append(subprocess.Popen([sys.executable,'-I','-B','-c',EXEC,str(sock.fileno()),CHILD,
                                                  'split' if split else 'single'],
                                                 pass_fds=(sock.fileno(),),env=env,stdin=subprocess.PIPE if split else subprocess.DEVNULL,
                                                 stdout=subprocess.PIPE,**identity))
                records[name] = [children[-1].pid,env['INVOCATION_ID'],uid]
        if split:
            for child in children:
                child.stdin.write((json.dumps(records)+'\n').encode())
                child.stdin.close()
        sender, coordinator = children
        result = coordinator.wait(timeout=30)
        if result != (-signal.SIGKILL if crash else 0) or coordinator.stdout.read() != b'receipt':
            raise RuntimeError('unexpected coordinator exit or missing validated receipt')
        if crash:
            # Observe at least one full second of the sender's descriptor check.
            try:
                sender.wait(timeout=1.25)
            except subprocess.TimeoutExpired:
                pass
        if sender.poll() is not None:
            raise RuntimeError('sender did not remain available after receipt')
        sender.terminate()
        if sender.wait(timeout=5) != 0 or sender.stdout.read() != b'send':
            raise RuntimeError('expected controlled shutdown and exactly one simulated SES call')
        if crash:
            print('coordinator SIGKILL after receipt, sender alive after 1.25s, SIGTERM exit=0, parent observed one call')
        print('FD34 material and isolated runtime verified, simulated SES calls=1, external sends=0')
        if split:
            print('distinct UID/GID, kernel peer credentials verified with synthetic systemd, coordinator denied access to sender material')
    finally:
        for child in children:
            if child.poll() is None:
                child.kill()
                child.wait()
            child.stdout.close()
            if child.stdin:
                child.stdin.close()


if __name__ == '__main__':
    main()
