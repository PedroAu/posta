"""Offline AWS response fixtures. No credentials, network, AWS CLI or host access."""

import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('post_p1_readonly_preflight',
                                               ROOT / 'scripts/post_p1_readonly_preflight.py')
M = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(M)


class FakeAWS:
    def __init__(self, *, truncated=False, denied=False, wrong_identity=False,
                 versioning_status='Enabled', over_limit=False, malformed=False):
        self.calls = []
        self.truncated = truncated
        self.denied = denied
        self.wrong_identity = wrong_identity
        self.versioning_status = versioning_status
        self.over_limit = over_limit
        self.malformed = malformed

    def __call__(self, service, operation, args):
        self.calls.append((service, operation, tuple(args)))
        if (service, operation) == ('sts', 'get-caller-identity'):
            return {'Account': '000000000000' if self.wrong_identity else M.ACCOUNT,
                    'Arn': 'arn:aws:sts::' + M.ACCOUNT + ':assumed-role/' + M.ROLE + '/session'}
        if (service, operation) == ('ec2', 'describe-instances'):
            return {'Reservations': [{'Instances': [{'InstanceId': M.INSTANCE,
                                                     'State': {'Name': 'running'}}]}]}
        if (service, operation) == ('ssm', 'describe-instance-information'):
            return {'InstanceInformationList': [{'InstanceId': M.INSTANCE, 'PingStatus': 'Online',
                                                 'PlatformType': 'Linux', 'AgentVersion': '3.3.5390.0'}]}
        if (service, operation) == ('iam', 'get-role'):
            return {'Role': {'Arn': 'arn:aws:iam::' + M.ACCOUNT + ':role/' + M.ROLE}}
        if (service, operation) == ('iam', 'get-account-summary'):
            return {'SummaryMap': {'RolePolicySizeQuota': 10240,
                                   'AttachedPoliciesPerRoleQuota': 10}}
        if (service, operation) == ('iam', 'list-role-policies'):
            return {'PolicyNames': list(M.EXPECTED_P1_POLICIES), 'IsTruncated': False}
        if (service, operation) == ('iam', 'list-attached-role-policies'):
            return {'AttachedPolicies': [{'PolicyArn': 'arn:aws:iam::aws:policy/ReadOnlyAccess'}],
                    'IsTruncated': False}
        if (service, operation) == ('iam', 'get-role-policy'):
            name = args[-1]
            return {'RoleName': M.ROLE, 'PolicyName': name,
                    'PolicyDocument': {'Version': '2012-10-17',
                                       'Statement': [{'Effect': 'Allow', 'Action': 'ssm:GetDocument',
                                                      'Resource': 'arn:aws:ssm:us-east-2:620444453976:document/PRIVATE'}]}}
        if (service, operation) == ('s3api', 'get-bucket-versioning'):
            return {'Status': self.versioning_status} if self.versioning_status is not None else {}
        if (service, operation) == ('s3api', 'list-object-versions'):
            if self.denied:
                raise M.PreflightError('s3api.list-object-versions', 'access_denied')
            if self.over_limit:
                return {'Versions': [{'Key': 'backups/row-' + str(i), 'VersionId': 'v' + str(i)}
                                     for i in range(101)], 'DeleteMarkers': [], 'IsTruncated': False}
            if self.malformed:
                return {'Versions': ['PRIVATE_SECRET'], 'DeleteMarkers': [], 'IsTruncated': False}
            return {'Versions': [{'Key': 'backups/PRIVATE_EMAIL@example.com.sqlite',
                                  'VersionId': 'PRIVATE_VERSION_TOKEN', 'Size': 123,
                                  'IsLatest': True, 'LastModified': '2026-12-03T00:00:00Z'},
                                 {'Key': 'backups/older.sqlite', 'VersionId': 'null',
                                  'Size': 12, 'IsLatest': False}],
                    'DeleteMarkers': [{'Key': 'backups/deleted.sqlite',
                                       'VersionId': 'delete-version', 'IsLatest': True}],
                    'IsTruncated': self.truncated}
        raise AssertionError('unexpected AWS call: ' + service + '.' + operation)


class PreflightTest(unittest.TestCase):
    def test_plan_does_not_call_aws(self):
        stream = io.StringIO()
        with patch('sys.argv', ['preflight']):
            with patch.object(M.subprocess, 'run', side_effect=AssertionError('AWS called')):
                with contextlib.redirect_stdout(stream):
                    self.assertEqual(M.main(), 0)
        plan = json.loads(stream.getvalue())
        self.assertEqual(plan['execution'], 'not_started')
        self.assertEqual(plan['maxS3Pages'], 1)
        self.assertEqual(plan['rowsRetainedLimit'], 100)

    def test_complete_report_sanitizes_keys_versions_and_policy_bodies(self):
        aws = FakeAWS()
        report, private = M.collect(aws)
        self.assertTrue(report['complete'])
        self.assertFalse(report['executionReady'])
        self.assertFalse(report['sendPermitted'])
        self.assertEqual(report['steps']['s3']['pagesRead'], 1)
        self.assertEqual(report['steps']['s3']['versionRowsObserved'], 2)
        self.assertEqual(report['steps']['s3']['deleteMarkersObserved'], 1)
        self.assertEqual(report['steps']['s3']['literalNullVersionIdsObserved'], 1)
        self.assertEqual(len(private), 3)
        public = json.dumps(report)
        for secret in ('PRIVATE_EMAIL', 'PRIVATE_VERSION_TOKEN', 'older.sqlite',
                       'deleted.sqlite', 'arn:aws:ssm:us-east-2'):
            self.assertNotIn(secret, public)
        self.assertEqual(report['steps']['iam']['attachedPolicyQuota'], 10)
        self.assertEqual(report['steps']['iam']['inlinePolicyCount'], 2)
        self.assertTrue(all(call[1] not in ('get-object', 'head-object', 'send-command',
                                            'put-role-policy', 'create-document') for call in aws.calls))
        list_calls = [args for service, op, args in aws.calls if op == 'list-object-versions']
        self.assertEqual(len(list_calls), 1)
        request = json.loads(list_calls[0][list_calls[0].index('--cli-input-json') + 1])
        self.assertEqual(request, {'Bucket': M.BUCKET, 'ExpectedBucketOwner': M.ACCOUNT,
                                   'Prefix': M.PREFIX, 'MaxKeys': 100})

    def test_identity_drift_stops_before_other_calls(self):
        aws = FakeAWS(wrong_identity=True)
        report, private = M.collect(aws)
        self.assertFalse(report['complete'])
        self.assertEqual(report['reason'], 'identity_mismatch')
        self.assertEqual(len(aws.calls), 1)
        self.assertEqual(private, [])

    def test_access_denied_and_truncated_page_remain_unknown(self):
        denied = FakeAWS(denied=True)
        report, private = M.collect(denied)
        self.assertFalse(report['complete'])
        self.assertEqual(report['reason'], 'access_denied')
        self.assertEqual(private, [])
        limited = FakeAWS(truncated=True)
        report, private = M.collect(limited)
        self.assertFalse(report['complete'])
        self.assertEqual(report['steps']['s3']['reason'], 's3_page_truncated')
        self.assertEqual(len(private), 3)

    def test_unset_bucket_versioning_is_not_reported_enabled(self):
        report, _ = M.collect(FakeAWS(versioning_status=None))
        self.assertEqual(report['steps']['s3']['bucketVersioning'], 'NotConfigured')

    def test_local_row_cap_keeps_listing_unknown(self):
        report, private = M.collect(FakeAWS(over_limit=True))
        self.assertFalse(report['complete'])
        self.assertEqual(report['steps']['s3']['reason'], 'local_row_limit')
        self.assertEqual(len(private), 100)

    def test_malformed_s3_entry_is_sanitized(self):
        report, private = M.collect(FakeAWS(malformed=True))
        self.assertFalse(report['complete'])
        self.assertEqual(report['reason'], 'entry_invalid')
        self.assertEqual(private, [])
        self.assertNotIn('PRIVATE_SECRET', json.dumps(report))

    def test_policy_url_decoding_and_private_file_permissions(self):
        self.assertEqual(M.policy_chars('%7B%22Version%22%3A%222012-10-17%22%7D'),
                         len('{"Version":"2012-10-17"}'))
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            path = home / '.codex' / 'posta-operations' / 'private'
            with patch.object(Path, 'home', return_value=home), patch.object(M, 'PRIVATE_DIR', path):
                saved = M.write_private([{'key': 'backups/PRIVATE_EMAIL@example.com',
                                          'versionId': 'PRIVATE_VERSION_TOKEN'}])
            self.assertEqual(saved.stat().st_mode & 0o777, 0o600)
            self.assertEqual(path.stat().st_mode & 0o777, 0o700)
            self.assertIn('PRIVATE_VERSION_TOKEN', saved.read_text())

    def test_cli_vector_is_fixed_and_endpoint_env_is_removed(self):
        observed = {}

        def fake_run(argv, **kwargs):
            observed['argv'] = argv
            observed['env'] = kwargs['env']
            return SimpleNamespace(returncode=0, stdout=b'{}', stderr=b'')

        with patch.dict(os.environ, {'AWS_ENDPOINT_URL': 'http://PRIVATE_ENDPOINT',
                                     'AWS_ENDPOINT_URL_S3': 'http://PRIVATE_ENDPOINT'}):
            with patch.object(M.subprocess, 'run', side_effect=fake_run):
                self.assertEqual(M.aws_runner('sts', 'get-caller-identity', []), {})
        self.assertEqual(observed['argv'][:5],
                         ['aws', '--profile', M.PROFILE, '--region', M.REGION])
        self.assertEqual(observed['argv'][-2:], ['sts', 'get-caller-identity'])
        self.assertIn('--no-paginate', observed['argv'])
        self.assertEqual(observed['env']['AWS_MAX_ATTEMPTS'], '1')
        self.assertFalse(any(key.startswith('AWS_ENDPOINT_URL') for key in observed['env']))


if __name__ == '__main__':
    unittest.main()
