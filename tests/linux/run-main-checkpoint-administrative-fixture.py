#!/usr/bin/env python3
"""Disposable image runner: build/install pinned admin then filesystem drills."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

if sys.platform!='linux' or os.geteuid()!=0 or not Path('/.dockerenv').exists() or os.environ.get('POSTA_ADMIN_WORKFLOW_FIXTURE')!='1':raise RuntimeError('isolated fixture only')
root=Path('/workspace');build=Path('/var/lib/posta-main-checkpoint-admin-build');inputs=build/'inputs'
inputs.mkdir(parents=True,mode=0o755);build.chmod(0o755);os.chown(build,1000,1000)
shutil.copyfile('/usr/local/bin/node',inputs/'node');(inputs/'node').chmod(0o555)
result=subprocess.run(['/usr/bin/setpriv','--reuid','1000','--regid','1000','--clear-groups','/usr/local/bin/node',str(root/'scripts/package-main-checkpoint-admin.mjs')],env={**os.environ,'ESBUILD_BINARY_PATH':'/fixture-deps/esbuild'},capture_output=True,check=True)
if result.stderr:raise RuntimeError('candidate stderr')
fact=json.loads(result.stdout);intake=Path('/etc/posta/intake');intake.mkdir(parents=True,mode=0o755)
pin=intake/'posta-main-checkpoint-admin-candidate.sha256';pin.write_text(fact['candidateSha256']+'\n');pin.chmod(0o400)
trust=intake/'posta-node22-runtime-trust.json';trust.write_text(json.dumps({'version':1,'protocol':'POSTA_INTAKE_NODE22_RUNTIME_TRUST_V1','major':22,'sha256':[hashlib.sha256((inputs/'node').read_bytes()).hexdigest()]})+'\n');trust.chmod(0o444)
command=['python3','-I','-B',str(root/'scripts/install-main-checkpoint-admin.py'),'--install']
first=subprocess.run(command,check=True,capture_output=True);second=subprocess.run(command,check=True,capture_output=True)
if first.stdout!=second.stdout or first.stderr or second.stderr:raise RuntimeError('installer replay mismatch')
# Changed protected approval or changed candidate is refused without overwriting.
pin.chmod(0o600);pin.write_text('f'*64+'\n');pin.chmod(0o400)
refused=subprocess.run(command,capture_output=True)
if refused.returncode==0:raise RuntimeError('candidate pin mismatch accepted')
pin.chmod(0o600);pin.write_text(fact['candidateSha256']+'\n');pin.chmod(0o400)
result=subprocess.run(['python3','-B','-m','unittest','discover','-s','tests','-p','main_checkpoint_migration_workflow_test.py'],cwd=root,env={**os.environ,'POSTA_ADMIN_WORKFLOW_PACKAGED':'1'})
if result.returncode:raise SystemExit(result.returncode)
print(json.dumps({'candidateSha256':fact['candidateSha256'],'installerIdempotent':True,'candidateMismatchRefused':True,'packagedWorker':True,'awsUsed':False,'systemdContainmentMocked':True,'admission':False,'send':False},sort_keys=True))
