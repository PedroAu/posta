#!/usr/bin/env python3
"""Fixed read-only AWS preflight candidate. No AWS call without --execute.

The public report contains counts and status only. S3 keys and VersionIds are
kept in a private, mode-0600 local journal for a later separate decision.
"""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import time
import uuid
from urllib.parse import unquote

PROFILE = 'rhcursos-email-deployer'
REGION = 'us-east-2'
ACCOUNT = '620444453976'
ROLE = 'rhcursos-email-deployer'
INSTANCE = 'i-088289af2e249c75e'
BUCKET = 'posta-host-storagebucket-utonebke37ib'
PREFIX = 'backups/'
MAX_S3_ROWS = 100
MAX_POLICIES = 32
MAX_RESPONSE_BYTES = 2_000_000
S3_LIST_INPUT = {'Bucket': BUCKET, 'ExpectedBucketOwner': ACCOUNT,
                 'Prefix': PREFIX, 'MaxKeys': MAX_S3_ROWS}
EXPECTED_P1_POLICIES = ('PostaSourceP1Publisher6b5e2e08',
                        'PostaSourceP1Runner6b5e2e08')
PRIVATE_DIR = Path.home() / '.codex' / 'posta-operations' / 'post-p1-readonly-preflight'


class PreflightError(Exception):
    def __init__(self, step, reason):
        super().__init__(reason)
        self.step = step
        self.reason = reason


def command(service, operation, *args):
    return ['aws', '--profile', PROFILE, '--region', REGION, '--no-cli-pager',
            '--no-cli-auto-prompt', '--cli-connect-timeout', '5',
            '--cli-read-timeout', '20', '--output', 'json', '--no-paginate',
            service, operation, *args]


def aws_runner(service, operation, args):
    step = service + '.' + operation
    try:
        env = os.environ.copy()
        env['AWS_MAX_ATTEMPTS'] = '1'
        env['AWS_PAGER'] = ''
        for name in tuple(env):
            if name.startswith('AWS_ENDPOINT_URL'):
                env.pop(name, None)
        result = subprocess.run(command(service, operation, *args), capture_output=True,
                                timeout=25, check=False, env=env)
    except (OSError, subprocess.TimeoutExpired):
        raise PreflightError(step, 'query_failed_or_timeout') from None
    if result.returncode:
        stderr = result.stderr.decode('utf-8', errors='ignore')
        reason = 'access_denied' if any(token in stderr for token in
                                        ('AccessDenied', 'UnauthorizedOperation', 'AccessDeniedException')) else 'query_failed'
        raise PreflightError(step, reason)
    if len(result.stdout) > MAX_RESPONSE_BYTES:
        raise PreflightError(step, 'response_over_limit')
    try:
        response = json.loads(result.stdout)
    except (ValueError, UnicodeError):
        raise PreflightError(step, 'response_invalid') from None
    if not isinstance(response, dict):
        raise PreflightError(step, 'response_invalid')
    return response


def call(runner, service, operation, *args):
    return runner(service, operation, list(args))


def policy_chars(document):
    if isinstance(document, str):
        try:
            document = json.loads(unquote(document))
        except ValueError:
            raise PreflightError('iam.get-role-policy', 'policy_document_invalid') from None
    if not isinstance(document, dict):
        raise PreflightError('iam.get-role-policy', 'policy_document_invalid')
    return len(json.dumps(document, separators=(',', ':'), ensure_ascii=False))


def iam_summary(runner):
    role = call(runner, 'iam', 'get-role', '--role-name', ROLE).get('Role', {})
    if role.get('Arn') != 'arn:aws:iam::' + ACCOUNT + ':role/' + ROLE:
        raise PreflightError('iam.get-role', 'role_identity_mismatch')
    account = call(runner, 'iam', 'get-account-summary').get('SummaryMap', {})
    quota = account.get('RolePolicySizeQuota')
    attach_quota = account.get('AttachedPoliciesPerRoleQuota')
    if not isinstance(quota, int) or not isinstance(attach_quota, int):
        raise PreflightError('iam.get-account-summary', 'quota_unavailable')
    inline = call(runner, 'iam', 'list-role-policies', '--role-name', ROLE)
    attached = call(runner, 'iam', 'list-attached-role-policies', '--role-name', ROLE)
    if inline.get('IsTruncated') is not False or attached.get('IsTruncated') is not False:
        raise PreflightError('iam.list-role-policies', 'iam_listing_truncated')
    names = inline.get('PolicyNames')
    attachments = attached.get('AttachedPolicies')
    if (not isinstance(names, list) or not isinstance(attachments, list) or
            len(names) > MAX_POLICIES or len(attachments) > MAX_POLICIES or
            any(not isinstance(name, str) for name in names)):
        raise PreflightError('iam.list-role-policies', 'iam_listing_over_limit_or_invalid')
    total = 0
    for name in names:
        policy = call(runner, 'iam', 'get-role-policy', '--role-name', ROLE, '--policy-name', name)
        if policy.get('RoleName') != ROLE or policy.get('PolicyName') != name:
            raise PreflightError('iam.get-role-policy', 'policy_identity_mismatch')
        total += policy_chars(policy.get('PolicyDocument'))
    return {'inlinePolicyCount': len(names), 'inlinePolicyCharactersCompact': total,
            'inlinePolicyQuota': quota, 'inlinePolicyHeadroomEstimate': quota - total,
            'attachedPolicyCount': len(attachments), 'attachedPolicyQuota': attach_quota,
            'expectedP1PolicyNamesPresent': {name: name in names for name in EXPECTED_P1_POLICIES},
            'sizeMethod': 'json_compact_nonwhitespace_estimate'}


def target_summary(runner):
    identity = call(runner, 'sts', 'get-caller-identity')
    arn = identity.get('Arn', '')
    expected = 'arn:aws:sts::' + ACCOUNT + ':assumed-role/' + ROLE + '/'
    if identity.get('Account') != ACCOUNT or not isinstance(arn, str) or not arn.startswith(expected):
        raise PreflightError('sts.get-caller-identity', 'identity_mismatch')
    ec2 = call(runner, 'ec2', 'describe-instances', '--instance-ids', INSTANCE)
    instances = [item for reservation in ec2.get('Reservations', [])
                 for item in reservation.get('Instances', [])]
    if len(instances) != 1 or instances[0].get('InstanceId') != INSTANCE:
        raise PreflightError('ec2.describe-instances', 'instance_mismatch')
    state = instances[0].get('State', {}).get('Name')
    ssm = call(runner, 'ssm', 'describe-instance-information', '--filters',
               'Key=InstanceIds,Values=' + INSTANCE)
    nodes = ssm.get('InstanceInformationList')
    if ssm.get('NextToken') or not isinstance(nodes, list) or len(nodes) != 1 or nodes[0].get('InstanceId') != INSTANCE:
        raise PreflightError('ssm.describe-instance-information', 'ssm_target_incomplete')
    ping = nodes[0].get('PingStatus')
    if state != 'running' or ping != 'Online':
        raise PreflightError('ec2.ssm', 'target_not_running_online')
    platform = nodes[0].get('PlatformType')
    agent = nodes[0].get('AgentVersion')
    return {'account': ACCOUNT, 'role': ROLE, 'instanceId': INSTANCE,
            'region': REGION, 'ec2State': state, 'ssmPing': ping,
            'ssmPlatform': platform if platform in ('Linux', 'Windows', 'MacOS') else 'unavailable',
            'ssmAgentVersion': agent if isinstance(agent, str) and
            re.fullmatch(r'[0-9]+(?:\.[0-9]+){1,4}', agent) else 'unavailable'}


def s3_summary(runner):
    versioning = call(runner, 's3api', 'get-bucket-versioning', '--bucket', BUCKET,
                      '--expected-bucket-owner', ACCOUNT)
    status = versioning.get('Status')
    if status not in ('Enabled', 'Suspended', None):
        raise PreflightError('s3api.get-bucket-versioning', 'versioning_status_invalid')
    page = call(runner, 's3api', 'list-object-versions', '--cli-input-json',
                json.dumps(S3_LIST_INPUT, separators=(',', ':')))
    versions = page.get('Versions', [])
    deletions = page.get('DeleteMarkers', [])
    if not isinstance(versions, list) or not isinstance(deletions, list):
        raise PreflightError('s3api.list-object-versions', 'page_invalid')
    truncated = page.get('IsTruncated')
    if not isinstance(truncated, bool):
        raise PreflightError('s3api.list-object-versions', 'pagination_state_invalid')
    all_items = [('version', item) for item in versions] + [('deleteMarker', item) for item in deletions]
    over_limit = len(all_items) > MAX_S3_ROWS
    private = []
    for kind, item in all_items[:MAX_S3_ROWS]:
        if not isinstance(item, dict):
            raise PreflightError('s3api.list-object-versions', 'entry_invalid')
        key, version_id = item.get('Key'), item.get('VersionId')
        if not isinstance(key, str) or not key.startswith(PREFIX) or not isinstance(version_id, str):
            raise PreflightError('s3api.list-object-versions', 'entry_invalid')
        private.append({'kind': kind, 'key': key, 'versionId': version_id,
                        'isLatest': item.get('IsLatest'),
                        'size': item.get('Size') if kind == 'version' else None,
                        'lastModified': item.get('LastModified')})
    complete = not truncated and not over_limit
    return ({'bucketVersioning': status or 'NotConfigured', 'pagesRead': 1,
             'rowsRetainedLimit': MAX_S3_ROWS, 'rowsReportedByS3': len(all_items),
             'versionRowsObserved': sum(item['kind'] == 'version' for item in private),
             'deleteMarkersObserved': sum(item['kind'] == 'deleteMarker' for item in private),
             'literalNullVersionIdsObserved': sum(item['versionId'] == 'null' for item in private),
             'listingComplete': complete,
             'backupRestoredOrVerified': False,
             'reason': None if complete else ('local_row_limit' if over_limit else 's3_page_truncated')}, private)


def collect(runner):
    report = {'protocol': 'POSTA_POST_P1_AWS_READONLY_PREFLIGHT_CANDIDATE_V1',
              'checkedAtUnix': int(time.time()), 'executionReady': False,
              'migrationSourceEligible': False, 'sendPermitted': False,
              'steps': {}}
    private = []
    try:
        report['steps']['target'] = target_summary(runner)
        report['steps']['iam'] = iam_summary(runner)
        report['steps']['s3'], private = s3_summary(runner)
        report['complete'] = bool(report['steps']['s3']['listingComplete'])
    except PreflightError as error:
        report['complete'] = False
        report['blockedAt'] = error.step
        report['reason'] = error.reason
    return report, private


def write_private(items):
    PRIVATE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    for directory in (Path.home() / '.codex', PRIVATE_DIR.parent, PRIVATE_DIR):
        details = directory.stat()
        if directory.is_symlink() or details.st_uid != os.getuid() or (details.st_mode & 0o022):
            raise PreflightError('local.journal', 'private_directory_unsafe')
    if PRIVATE_DIR.stat().st_mode & 0o077:
        raise PreflightError('local.journal', 'private_directory_unsafe')
    path = PRIVATE_DIR / ('versions-' + str(int(time.time())) + '-' + uuid.uuid4().hex + '.json')
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            json.dump({'bucket': BUCKET, 'prefix': PREFIX, 'observed': items}, stream,
                      separators=(',', ':'), ensure_ascii=True)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
    except Exception:
        raise PreflightError('local.journal', 'private_journal_write_failed') from None
    return path


def main():
    parser = argparse.ArgumentParser(description='Prepare or execute fixed read-only Posta AWS preflight')
    parser.add_argument('--execute', action='store_true', help='make the fixed read-only AWS calls')
    args = parser.parse_args()
    if not args.execute:
        print(json.dumps({'execution': 'not_started', 'profile': PROFILE, 'region': REGION,
                          'instanceId': INSTANCE, 'bucket': BUCKET, 'prefix': PREFIX,
                          'maxS3Pages': 1, 'rowsRetainedLimit': MAX_S3_ROWS,
                          'requiresExecuteFlag': True}, separators=(',', ':')))
        return 0
    try:
        report, private = collect(aws_runner)
    except Exception:
        print(json.dumps({'protocol': 'POSTA_POST_P1_AWS_READONLY_PREFLIGHT_CANDIDATE_V1',
                          'executionReady': False, 'complete': False,
                          'blockedAt': 'local.runner', 'reason': 'unexpected_response'},
                         separators=(',', ':')))
        return 1
    if private:
        try:
            write_private(private)
            report['privateJournalWritten'] = True
        except Exception:
            report['complete'] = False
            report['blockedAt'] = 'local.journal'
            report['reason'] = 'private_journal_write_failed'
    print(json.dumps(report, separators=(',', ':'), ensure_ascii=True))
    return 0 if report['complete'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
