#!/usr/bin/env python3
"""Build/check exact local P1 and reconciliation candidates; never call AWS."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import zlib

ROOT = Path(__file__).resolve().parents[1]
OUT = 'infra/aws/candidates/source-p1/'
P0 = 'docs/qa/source-p0-execution-20261203-host.json'
SOURCES = ('scripts/posta_host_inventory.py','infra/aws/candidates/source-p0/collector.py',
           'scripts/diagnostic_sqlite_snapshot.py','scripts/posta_source_p1_envelope.py')
ACCOUNT, REGION, INSTANCE, ROLE = '620444453976','us-east-2','i-088289af2e249c75e','rhcursos-email-deployer'


def encoded(value):
    return json.dumps(value,indent=2,ensure_ascii=True)+'\n'


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def build():
    expected = json.loads((ROOT/P0).read_bytes())
    raw_p0 = (ROOT/'docs/qa/source-p0-execution-20261203-stdout.raw.json').read_bytes()
    assert json.loads(raw_p0) == expected
    assert sha(raw_p0) == '71c36edf9547b6bbd44e4cc91945519917a53dc694547e461c371c9d3317b2f2'
    config = {'packageId':'p1-main-20261203-906846c-r1','source':'/opt/posta/data/posta.sqlite',
        'stagingParent':'/var/lib/posta-source-proof','p0Sha256':sha(raw_p0),
        'sourceMaxBytes':16777216,'shmMaxBytes':1048576,'snapshotMaxBytes':16777216,
        'minFreeBytes':1073741824,'snapshotSeconds':90,'restoreSeconds':30}
    modules = [{'path':p,'source':(ROOT/p).read_text(),'sha256':sha((ROOT/p).read_bytes())} for p in SOURCES]
    payload = json.dumps({'modules':modules,'config':config,'expected':expected},separators=(',',':')).encode()
    payload_sha = sha(payload)
    compressed = base64.b64encode(zlib.compress(payload,9)).decode()
    files = {OUT+'config.json':encoded(config)}
    info = {}
    for mode in ('snapshot','reconcile'):
        # All inputs are embedded. There is no remote parameter, import path or
        # executable file written to the host by this envelope.
        code = '\n'.join([
            'import base64,hashlib,json,resource,sys,types,zlib',
            'try:',
            ' resource.setrlimit(resource.RLIMIT_CORE,(0,0))',
            ' resource.setrlimit(resource.RLIMIT_AS,(536870912,536870912))',
            ' resource.setrlimit(resource.RLIMIT_CPU,(120,120))',
            ' resource.setrlimit(resource.RLIMIT_FSIZE,(33554432,33554432))',
            ' resource.setrlimit(resource.RLIMIT_NOFILE,(128,128))',
            f" raw=zlib.decompress(base64.b64decode('{compressed}'))",
            f" assert hashlib.sha256(raw).hexdigest()=='{payload_sha}'",
            ' data=json.loads(raw); mods=[]',
            " with open(sys.executable,'rb') as executable: executable_bytes=executable.read(33554433)",
            " assert len(executable_bytes)<=33554432 and hashlib.sha256(executable_bytes).hexdigest()==data['expected']['runtimes']['python']['executableSha256']['value']",
            " def deny_process(event,args):",
            "  if event.startswith('subprocess.') or event in {'os.system','os.fork','os.forkpty','os.exec','os.posix_spawn','os.spawn','pty.spawn'}: raise RuntimeError('process_launch_not_permitted')",
            ' sys.addaudithook(deny_process)',
            " for item in data['modules']:",
            "  source=item['source'].encode(); assert hashlib.sha256(source).hexdigest()==item['sha256']",
            "  module=types.ModuleType('posta_p1_reviewed_'+str(len(mods)))",
            "  exec(compile(source,item['path'],'exec'),module.__dict__); mods.append(module)",
            (" report=mods[3].execute(mods[2],mods[1],mods[0],data['expected'],data['config'])" if mode=='snapshot' else " report=mods[3].reconcile(data['config'])"),
            ' sys.stdout.write(mods[3].render(report))',
            'except BaseException:',
            ' sys.exit(1)',
        ])
        command=("#!/bin/sh\nset -eu\numask 077\nexport LC_ALL=C\n"
            +"if /usr/bin/timeout --foreground --signal=TERM --kill-after=5s 240s /usr/bin/python3 -I -B - <<'POSTA_SOURCE_P1_FIXED'\n"
            +code+"\nPOSTA_SOURCE_P1_FIXED\nthen\n exit 0\nelse\n"
            +" printf '%s\\n' '{\"protocol\":\"POSTA_SOURCE_P1_DIAGNOSTIC_V1\",\"diagnosticComplete\":false,\"ready\":false,\"migrationSourceEligible\":false,\"error\":\"diagnostic_unavailable_or_uncertain\"}'\n exit 1\nfi\n")
        document={'schemaVersion':'2.2','description':f'Fixed Posta P1 {mode}; diagnostic only, no migration/send/cleanup; no parameters.',
            'parameters':{},'mainSteps':[{'action':'aws:runShellScript','name':'sourceP1'+mode.title(),
            'precondition':{'StringEquals':['platformType','Linux']},'inputs':{'timeoutSeconds':'270','runCommand':[command]}}]}
        text=encoded(document); digest=sha(text.encode()); assert len(text.encode()) < 65536
        name='PostaSourceP1'+mode.title()+'-'+digest[:16]
        arn=f'arn:aws:ssm:{REGION}:{ACCOUNT}:document/{name}'
        create={'Name':name,'DocumentType':'Command','DocumentFormat':'JSON','TargetType':'/AWS::EC2::Instance','VersionName':'v1-'+digest,'Content':text}
        request={'DocumentName':name,'DocumentVersion':'1','DocumentHash':digest,'DocumentHashType':'Sha256',
            'InstanceIds':[INSTANCE],'Comment':f"P1 {mode} {config['packageId']}; diagnostic only",'Parameters':{},
            'TimeoutSeconds':60,'MaxConcurrency':'1','MaxErrors':'0','CloudWatchOutputConfig':{'CloudWatchOutputEnabled':False}}
        for suffix,value in [('document',document),('create',create),('request.candidate',request)]:
            files[OUT+mode+'.'+suffix+'.json']=encoded(value)
        info[mode]={'name':name,'arn':arn,'version':'1','documentSha256':digest,'documentBytes':len(text.encode()),'plugin':document['mainSteps'][0]['name']}
    arns=[item['arn'] for item in info.values()]
    condition={'StringEquals':{'aws:RequestedRegion':REGION}}
    publisher={'Version':'2012-10-17','Statement':[{'Effect':'Allow','Action':['ssm:CreateDocument','ssm:GetDocument','ssm:DescribeDocument'],'Resource':arns,'Condition':condition}]}
    runner={'Version':'2012-10-17','Statement':[
        {'Effect':'Allow','Action':'ssm:SendCommand','Resource':arns+[f'arn:aws:ec2:{REGION}:{ACCOUNT}:instance/{INSTANCE}'],'Condition':condition},
        {'Effect':'Allow','Action':['ssm:GetCommandInvocation','ssm:ListCommandInvocations','ssm:ListCommands'],'Resource':'*','Condition':condition}]}
    for label,policy in [('publisher',publisher),('runner',runner)]:
        files[OUT+label+'-policy.json']=encoded(policy)
        files[OUT+'put-'+label+'.json']=encoded({'RoleName':ROLE,'PolicyName':'PostaSourceP1'+label.title()+payload_sha[:8],'PolicyDocument':encoded(policy)})
    additions=sum(len(json.dumps(p,separators=(',',':'))) for p in (publisher,runner))
    files[OUT+'manifest.json']=encoded({'protocol':'POSTA_SOURCE_P1_CANDIDATE_V1','executionReady':False,
        'baseCommit':'906846c60382af7ec6c8896481eb8594434c9e0d','p0EvidenceCommit':'68c0f46','p0RawSha256':sha(raw_p0),
        'accountId':ACCOUNT,'region':REGION,'instanceId':INSTANCE,'roleName':ROLE,'bundleSha256':payload_sha,
        'sources':{item['path']:item['sha256'] for item in modules},'documents':info,
        'fileHashes':{name:sha(text.encode()) for name,text in files.items()},
        'observedP0Bytes':{'database':2625536,'wal':4124152,'shm':32768,'free':17517928448},
        'budgets':{'softSnapshotBytes':16777216,'perFileRlimitBytes':33554432,'minimumFreeBytes':1073741824,'addressSpaceBytes':536870912,'cpuSeconds':120,'externalDeadlineSeconds':240,'externalKillGraceSeconds':5,'ssmPluginSeconds':270,'stdoutBytes':20000,'physicalAggregateQuotaQualified':False},
        'iamHistoricalProjection':{'p0InstalledCharacters':8583,'candidateAdditionalCharacters':additions,'projectedTotalCharacters':8583+additions,'inlineLimit':10240,'historicalProjectionFits':8583+additions<=10240,'mustReinventoryBeforePublication':True},
        'requires':['architect_review','qa_review','specific_execution_approval','fresh_target_and_iam_preflight','AWS_document_byte_hash_readback_matches_candidate','durable_local_intent_before_one_SendCommand','host_limit_review'],
        'migrationSourceEligible':False,'cleanupIncluded':False,'externalBackupIncluded':False,'authorityReadIncluded':False})
    return files


def main():
    parser=argparse.ArgumentParser(); parser.add_argument('--write',action='store_true');args=parser.parse_args()
    files=build()
    for name,text in files.items():
        path=ROOT/name
        if args.write:
            path.parent.mkdir(parents=True,exist_ok=True);path.write_text(text)
        elif not path.is_file() or path.read_text()!=text:
            raise SystemExit('candidate drift: '+name)
    print(files[OUT+'manifest.json'])


if __name__=='__main__':
    main()
