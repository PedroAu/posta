#!/usr/bin/env python3
"""Deterministically build or check the local P0 SSM candidate. No AWS/host calls."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import zlib

ROOT = Path(__file__).resolve().parents[1]
OUT = 'infra/aws/candidates/source-p0/'
SOURCES = ('scripts/posta_host_inventory.py', OUT + 'collector.py')
ACCOUNT = '620444453976'
REGION = 'us-east-2'
INSTANCE = 'i-088289af2e249c75e'
ROLE = 'rhcursos-email-deployer'


def encoded(value):
    return json.dumps(value, indent=2, ensure_ascii=False) + '\n'


def digest(value):
    return hashlib.sha256(value).hexdigest()


def build():
    bundle = []
    for path in SOURCES:
        source = (ROOT/path).read_text()
        bundle.append({'path': path, 'sha256': digest(source.encode()), 'source': source})
    raw = json.dumps(bundle, separators=(',', ':'), ensure_ascii=True).encode()
    bundle_sha = digest(raw)
    compressed = base64.b64encode(zlib.compress(raw, 9)).decode()
    python = '\n'.join((
        'import base64,hashlib,json,sys,types,zlib',
        'try:',
        f" raw=zlib.decompress(base64.b64decode('{compressed}'))",
        f" assert hashlib.sha256(raw).hexdigest()=='{bundle_sha}'",
        ' mods=[]',
        ' for item in json.loads(raw):',
        "  source=item['source'].encode()",
        "  assert hashlib.sha256(source).hexdigest()==item['sha256']",
        "  module=types.ModuleType('p0_reviewed_'+str(len(mods)))",
        "  exec(compile(source,item['path'],'exec'),module.__dict__)",
        '  mods.append(module)',
        ' result=mods[1].collect(mods[0])',
        " output=json.dumps(result,separators=(',',':'),ensure_ascii=True)",
        ' assert len(output.encode())<=20000',
        ' print(output)',
        'except Exception as error:',
        " sys.exit(2 if str(error)=='report_exceeds_ssm_budget' else 1)",
    ))
    command = ("#!/bin/sh\nset -eu\nexport LC_ALL=C\n"
               "if /usr/bin/timeout --signal=TERM --kill-after=5s 220s "
               "/usr/bin/python3 -I -B - <<'POSTA_SOURCE_P0_FIXED'\n" + python +
               "\nPOSTA_SOURCE_P0_FIXED\n"
               "then\n  exit 0\nelse\n  rc=$?\n"
               "  if [ \"$rc\" -eq 2 ]; then\n"
               "    printf '%s\\n' '{\"protocol\":\"POSTA_SOURCE_P0_METADATA_V1\",\"ready\":false,\"error\":\"report_exceeds_ssm_budget\"}'\n"
               "  else\n"
               "    printf '%s\\n' '{\"protocol\":\"POSTA_SOURCE_P0_METADATA_V1\",\"ready\":false,\"error\":\"inspection_failed_or_timeout\"}'\n"
               "  fi\n  exit 1\nfi\n")
    document = {'schemaVersion': '2.2',
        'description': 'Fixed read-only Posta MAIN source P0 metadata; no SQLite connection, env, service mutation or parameters.',
        'parameters': {}, 'mainSteps': [{'action': 'aws:runShellScript', 'name': 'inspectSourceScope',
        'precondition': {'StringEquals': ['platformType', 'Linux']},
        'inputs': {'timeoutSeconds': '240', 'runCommand': [command]}}]}
    document_text = encoded(document)
    doc_sha = digest(document_text.encode())
    name = 'PostaSourceP0-' + doc_sha
    arn = f'arn:aws:ssm:{REGION}:{ACCOUNT}:document/{name}'
    create = {'Name': name, 'DocumentType': 'Command', 'DocumentFormat': 'JSON',
              'TargetType': '/AWS::EC2::Instance', 'VersionName': 'v1-' + doc_sha,
              'Content': document_text}
    request = {'DocumentVersion': '1', 'InstanceIds': [INSTANCE],
               'Comment': 'Posta source P0 metadata only; no SQLite, env, service change or send',
               'TimeoutSeconds': 60, 'MaxConcurrency': '1', 'MaxErrors': '0',
               'CloudWatchOutputConfig': {'CloudWatchOutputEnabled': False},
               'DocumentName': name,
               'DocumentHash': 'REQUIRES_VERIFIED_AWS_SHA256_AFTER_PUBLICATION',
               'DocumentHashType': 'Sha256', 'Parameters': {}}
    region_condition = {'StringEquals': {'aws:RequestedRegion': REGION}}
    publisher = {'Version': '2012-10-17', 'Statement': [
        {'Sid': 'PublishOnlyThisP0Document', 'Effect': 'Allow',
         'Action': ['ssm:CreateDocument', 'ssm:GetDocument', 'ssm:DescribeDocument'],
         'Resource': arn},
        {'Sid': 'ReadOnlyTargetDiscoveryInOhio', 'Effect': 'Allow',
         'Action': ['ec2:DescribeInstances', 'ssm:DescribeInstanceInformation'],
         'Resource': '*', 'Condition': region_condition}]}
    runner = {'Version': '2012-10-17', 'Statement': [
        {'Sid': 'RunOnlyFixedP0DocumentOnPostaInstance', 'Effect': 'Allow',
         'Action': 'ssm:SendCommand', 'Resource': [arn,
         f'arn:aws:ec2:{REGION}:{ACCOUNT}:instance/{INSTANCE}']},
        {'Sid': 'VerifyOnlyFixedP0Document', 'Effect': 'Allow',
         'Action': ['ssm:GetDocument', 'ssm:DescribeDocument'], 'Resource': arn},
        {'Sid': 'ReadP0InvocationInOhio', 'Effect': 'Allow',
         'Action': ['ssm:GetCommandInvocation', 'ssm:ListCommandInvocations'],
         'Resource': '*', 'Condition': region_condition}]}
    files = {OUT + 'document.json': document_text,
             OUT + 'create.json': encoded(create),
             OUT + 'request.template.json': encoded(request),
             OUT + 'publisher-policy.json': encoded(publisher),
             OUT + 'runner-policy.json': encoded(runner),
             OUT + 'put-publisher.json': encoded({'RoleName': ROLE,
                    'PolicyName': 'PostaSourceP0Publisher' + doc_sha[:8],
                    'PolicyDocument': encoded(publisher)}),
             OUT + 'put-runner.json': encoded({'RoleName': ROLE,
                    'PolicyName': 'PostaSourceP0Runner' + doc_sha[:8],
                    'PolicyDocument': encoded(runner)}),
             OUT + 'discovery-requests.json': encoded({
                    'region': REGION, 'expectedAccountId': ACCOUNT,
                    'stsGetCallerIdentity': {},
                    'ec2DescribeInstances': {'InstanceIds': [INSTANCE]},
                    'ssmDescribeInstanceInformation': {'Filters': [
                        {'Key': 'InstanceIds', 'Values': [INSTANCE]}]}})}
    return files, {'name': name, 'arn': arn, 'documentSha256': doc_sha,
                   'documentBytes': len(document_text.encode()), 'bundleSha256': bundle_sha,
                   'sources': {x['path']: x['sha256'] for x in bundle}}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--write', action='store_true')
    args = parser.parse_args()
    files, info = build()
    for name, content in files.items():
        path = ROOT/name
        if args.write:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        elif not path.is_file() or path.read_text() != content:
            raise SystemExit('candidate drift: ' + name)
    print(json.dumps(info, indent=2))


if __name__ == '__main__':
    main()
