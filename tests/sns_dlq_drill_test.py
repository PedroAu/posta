import importlib.util
import io
import json
import os
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
HANDLER = ROOT / 'infra/aws/candidates/sns-dlq-drill-handler.py'
TEMPLATE = ROOT / 'infra/aws/candidates/sns-dlq-isolated-drill.json'
SPEC = importlib.util.spec_from_file_location('sns_drill', HANDLER)
module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(module)
DRIVER_SPEC = importlib.util.spec_from_file_location('sns_drill_driver', ROOT / 'scripts/sns-dlq-isolated-drill.py')
driver = importlib.util.module_from_spec(DRIVER_SPEC)
DRIVER_SPEC.loader.exec_module(driver)
TOPIC = 'arn:aws:sns:us-east-2:620444453976:synthetic-drill'


def event(kind, topic=TOPIC, **extra):
    return {'requestContext': {'http': {'method': 'POST'}}, 'headers': {'x-amz-sns-topic-arn': topic, 'x-amz-sns-message-type': kind}, 'body': json.dumps({'Type': kind, 'TopicArn': topic, **extra})}


class Drill(unittest.TestCase):
    def test_handler_confirms_only_its_topic_and_rejects_notifications(self):
        calls = []
        fake = types.SimpleNamespace(client=lambda name: types.SimpleNamespace(confirm_subscription=lambda **args: calls.append((name, args))))
        with patch.dict(os.environ, {'DRILL_TOPIC_ARN': TOPIC}), patch.dict(sys.modules, {'boto3': fake}):
            self.assertEqual(module.handler(event('SubscriptionConfirmation', Token='synthetic-token'), None)['statusCode'], 200)
            self.assertEqual(calls, [('sns', {'TopicArn': TOPIC, 'Token': 'synthetic-token'})])
            self.assertEqual(module.handler(event('SubscriptionConfirmation', topic='arn:aws:sns:us-east-2:620444453976:other', Token='bad'), None)['statusCode'], 400)
            self.assertEqual(module.handler(event('Notification', Message='synthetic only'), None)['statusCode'], 503)
            self.assertEqual(len(calls), 1)
            self.assertEqual(module.handler({'body': 'x' * 20000, 'requestContext': {'http': {'method': 'POST'}}}, None)['statusCode'], 400)

    def test_template_is_isolated_and_handler_matches(self):
        template = json.loads(TEMPLATE.read_text())
        resources = template['Resources']
        self.assertNotIn('AWS::SNS::Subscription', [v['Type'] for v in resources.values()])
        self.assertNotIn('posta-ses-events', TEMPLATE.read_text())
        self.assertFalse(resources['DrillQueue']['Properties']['SqsManagedSseEnabled'])
        self.assertEqual(resources['DrillQueue']['Properties']['MessageRetentionPeriod'], 3600)
        function = resources['DrillFunction']['Properties']
        self.assertEqual(function['Code']['ZipFile'], HANDLER.read_text())
        self.assertEqual(function['ReservedConcurrentExecutions'], 1)
        self.assertEqual(resources['DrillUrl']['Properties']['AuthType'], 'NONE')
        policy = resources['DrillRole']['Properties']['Policies'][0]['PolicyDocument']['Statement']
        self.assertEqual(policy, [{'Effect': 'Allow', 'Action': 'sns:ConfirmSubscription', 'Resource': {'Ref': 'DrillTopic'}}])

    def test_shared_concurrency_candidate_diff_is_explicit(self):
        baseline = json.loads(TEMPLATE.read_text())
        candidate = json.loads((ROOT / 'infra/aws/candidates/sns-dlq-isolated-drill-shared-concurrency.json').read_text())
        self.assertNotIn('ReservedConcurrentExecutions', candidate['Resources']['DrillFunction']['Properties'])
        candidate['Resources']['DrillFunction']['Properties']['ReservedConcurrentExecutions'] = 1
        candidate['Description'] = baseline['Description']
        self.assertEqual(candidate, baseline)

    def test_kms_candidate_changes_only_queue_key_and_declared_output(self):
        baseline = json.loads((ROOT / 'infra/aws/candidates/sns-dlq-isolated-drill-shared-concurrency.json').read_text())
        candidate = json.loads((ROOT / 'infra/aws/candidates/sns-dlq-kms-isolated-drill.json').read_text())
        key = candidate['Resources'].pop('DrillKey')
        self.assertEqual(key['Type'], 'AWS::KMS::Key')
        self.assertEqual(key['DeletionPolicy'], 'Delete')
        self.assertEqual(key['UpdateReplacePolicy'], 'Delete')
        self.assertEqual(key['Properties']['PendingWindowInDays'], 7)
        self.assertEqual(key['Properties']['KeyPolicy']['Statement'][1], {
            'Sid': 'SnsForAccount', 'Effect': 'Allow', 'Principal': {'Service': 'sns.amazonaws.com'},
            'Action': ['kms:Decrypt', 'kms:GenerateDataKey'], 'Resource': '*',
            'Condition': {'StringEquals': {'aws:SourceAccount': {'Ref': 'AWS::AccountId'}}},
        })
        queue = candidate['Resources']['DrillQueue']['Properties']
        self.assertEqual(queue.pop('KmsMasterKeyId'), {'Fn::GetAtt': ['DrillKey', 'Arn']})
        queue['SqsManagedSseEnabled'] = False
        self.assertEqual(candidate['Outputs'].pop('KeyArn'), {'Value': {'Fn::GetAtt': ['DrillKey', 'Arn']}})
        candidate['Description'] = baseline['Description']
        self.assertEqual(candidate, baseline)

    def test_driver_guards_and_runs_one_synthetic_message(self):
        stack = 'posta-sns-dlq-drill-12345678'
        topic = f'arn:aws:sns:us-east-2:620444453976:{stack}-DrillTopic-abc'
        name = f'{stack}-DrillQueue-abc'
        queue_url = f'https://sqs.us-east-2.amazonaws.com/620444453976/{name}'
        queue = f'arn:aws:sqs:us-east-2:620444453976:{name}'
        endpoint = 'https://abcdef.lambda-url.us-east-2.on.aws/'
        subscription = topic + ':test-subscription'
        outputs = [{'OutputKey': key, 'OutputValue': value} for key, value in {'TopicArn': topic, 'QueueArn': queue, 'QueueUrl': queue_url, 'Endpoint': endpoint}.items()]
        physical = [{'LogicalResourceId': key, 'PhysicalResourceId': value, 'ResourceStatus': 'CREATE_COMPLETE'} for key, value in {'DrillTopic': topic, 'DrillQueue': queue_url, 'DrillFunction': 'function'}.items()]
        calls = []
        state = {'subscribed': False, 'marker': None, 'wrong_account': False, 'extra_subscriber': False}
        def aws(*args):
            calls.append(args)
            action = args[:2]
            if action == ('sts', 'get-caller-identity'): return {'Account': '000000000000' if state['wrong_account'] else driver.ACCOUNT}
            if action == ('cloudformation', 'describe-stacks'): return {'Stacks': [{'StackName': stack, 'StackStatus': 'CREATE_COMPLETE', 'Outputs': outputs}]}
            if action == ('cloudformation', 'get-template'): return {'TemplateBody': json.loads(TEMPLATE.read_text())}
            if action == ('cloudformation', 'list-stack-resources'): return {'StackResourceSummaries': physical}
            if action == ('lambda', 'get-function-url-config'): return {'FunctionUrl': endpoint, 'AuthType': 'NONE'}
            if action == ('sns', 'list-subscriptions-by-topic'):
                subs = [{'SubscriptionArn': subscription, 'Endpoint': endpoint, 'Protocol': 'https'}] if state['subscribed'] else []
                if state['extra_subscriber']: subs.append({'SubscriptionArn': topic + ':other', 'Endpoint': 'other', 'Protocol': 'https'})
                return {'Subscriptions': subs}
            if action == ('sns', 'subscribe'): state['subscribed'] = True; return {'SubscriptionArn': subscription}
            if action == ('sns', 'get-subscription-attributes'): return {'Attributes': {'PendingConfirmation': 'false', 'TopicArn': topic, 'Endpoint': endpoint, 'RedrivePolicy': json.dumps({'deadLetterTargetArn': queue}), 'DeliveryPolicy': json.dumps(driver.TEST_DELIVERY_POLICY), 'EffectiveDeliveryPolicy': json.dumps(driver.TEST_DELIVERY_POLICY)}}
            if action == ('sns', 'publish'): state['marker'] = args[args.index('--message') + 1]; return {'MessageId': 'synthetic-id'}
            if action == ('sqs', 'receive-message'): return {'Messages': [{'Body': json.dumps({'Message': state['marker'], 'MessageId': 'synthetic-id'})}]}
            raise AssertionError(action)
        resources = driver.verified_resources(aws, stack)
        result = driver.run(aws, resources, sleep=lambda _: None)
        subscribe = next(call for call in calls if call[:2] == ('sns', 'subscribe'))
        attrs = json.loads(subscribe[subscribe.index('--attributes') + 1])
        self.assertEqual(json.loads(attrs['DeliveryPolicy']), driver.TEST_DELIVERY_POLICY)
        self.assertTrue(result['marker_matches'])
        self.assertTrue(result['message_id_matches'])
        self.assertEqual(result['known_fields_present'], ['MessageId', 'Message'])
        self.assertFalse(result['topic_matches'])
        self.assertFalse(result['signature_verified'])
        self.assertFalse(result['message_deleted'])
        self.assertEqual(sum(call[:2] == ('sns', 'publish') for call in calls), 1)
        self.assertFalse(any('delete-message' in call for call in calls))
        state['wrong_account'] = True
        with self.assertRaises(RuntimeError): driver.verified_resources(aws, stack)
        with self.assertRaises(ValueError): driver.verified_resources(aws, 'posta-host')

    def test_driver_does_not_publish_if_topic_changes(self):
        topic = 'arn:aws:sns:us-east-2:620444453976:synthetic'
        queue = 'arn:aws:sqs:us-east-2:620444453976:synthetic'
        endpoint = 'https://abcdef.lambda-url.us-east-2.on.aws/'
        calls = []
        def aws(*args):
            calls.append(args)
            if args[:2] == ('sns', 'subscribe'): return {'SubscriptionArn': topic + ':one'}
            if args[:2] == ('sns', 'get-subscription-attributes'): return {'Attributes': {'PendingConfirmation': 'false', 'TopicArn': topic, 'Endpoint': endpoint, 'RedrivePolicy': json.dumps({'deadLetterTargetArn': queue}), 'DeliveryPolicy': json.dumps(driver.TEST_DELIVERY_POLICY), 'EffectiveDeliveryPolicy': json.dumps(driver.TEST_DELIVERY_POLICY)}}
            if args[:2] == ('sns', 'list-subscriptions-by-topic'): return {'Subscriptions': [{'SubscriptionArn': topic + ':one', 'Endpoint': endpoint, 'Protocol': 'https'}, {'SubscriptionArn': topic + ':other'}]}
            raise AssertionError(args)
        with self.assertRaises(RuntimeError): driver.run(aws, (topic, queue, 'synthetic-url', endpoint), sleep=lambda _: None)
        self.assertFalse(any(call[:2] == ('sns', 'publish') for call in calls))

    def test_driver_refuses_missing_or_changed_effective_retry_policy_before_publish(self):
        topic, queue, endpoint = 'topic', 'queue', 'endpoint'
        for variant in ('missing', 'drift', 'boolean'):
            calls = []
            effective = dict(driver.TEST_RETRY)
            if variant == 'drift': effective['numRetries'] = 50
            if variant == 'boolean': effective['numRetries'] = True
            def aws(*args):
                calls.append(args[:2])
                if args[:2] == ('sns', 'subscribe'): return {'SubscriptionArn': topic + ':one'}
                if args[:2] == ('sns', 'get-subscription-attributes'):
                    attrs = {'PendingConfirmation': 'false', 'TopicArn': topic, 'Endpoint': endpoint, 'RedrivePolicy': json.dumps({'deadLetterTargetArn': queue}), 'DeliveryPolicy': json.dumps(driver.TEST_DELIVERY_POLICY)}
                    if variant != 'missing': attrs['EffectiveDeliveryPolicy'] = json.dumps({'healthyRetryPolicy': effective})
                    return {'Attributes': attrs}
                raise AssertionError(args)
            with self.assertRaises(RuntimeError): driver.run(aws, (topic, queue, 'url', endpoint), sleep=lambda _: None)
            self.assertNotIn(('sns', 'publish'), calls)

    def test_delivery_policy_accepts_sns_normalization_and_rejects_drift(self):
        normalized = {'healthyRetryPolicy': dict(driver.TEST_RETRY), 'sicklyRetryPolicy': None,
                      'throttlePolicy': None, 'requestPolicy': None, 'guaranteed': False}
        self.assertTrue(driver.delivery_policy_matches(json.dumps(normalized)))
        for change in ({'guaranteed': True}, {'throttlePolicy': {'maxReceivesPerSecond': 1}},
                       {'unexpected': 1}, {'healthyRetryPolicy': {**driver.TEST_RETRY, 'numRetries': True}},
                       {'healthyRetryPolicy': {**driver.TEST_RETRY, 'numRetries': 3}}):
            self.assertFalse(driver.delivery_policy_matches(json.dumps({**normalized, **change})))

    def test_kms_stack_inspection_fails_closed_on_key_or_queue_drift(self):
        stack = 'posta-sns-dlq-drill-12345678'
        topic = f'arn:aws:sns:us-east-2:620444453976:{stack}-DrillTopic-abc'
        name = f'{stack}-DrillQueue-abc'
        url = f'https://sqs.us-east-2.amazonaws.com/620444453976/{name}'
        queue = f'arn:aws:sqs:us-east-2:620444453976:{name}'
        key_id = '01234567-89ab-cdef-0123-456789abcdef'
        key_arn = f'arn:aws:kms:us-east-2:620444453976:key/{key_id}'
        endpoint = 'https://abcdef.lambda-url.us-east-2.on.aws/'
        outputs = [{'OutputKey': k, 'OutputValue': v} for k, v in {'TopicArn': topic, 'QueueArn': queue, 'QueueUrl': url, 'Endpoint': endpoint, 'KeyArn': key_arn}.items()]
        physical = [{'LogicalResourceId': k, 'PhysicalResourceId': v, 'ResourceStatus': 'CREATE_COMPLETE'} for k, v in {'DrillTopic': topic, 'DrillQueue': url, 'DrillFunction': 'function', 'DrillKey': key_id}.items()]
        state = {'key_state': 'Enabled', 'queue_key': key_arn, 'physical_key': key_id}
        calls = []
        def aws(*args):
            calls.append(args)
            action = args[:2]
            if action == ('sts', 'get-caller-identity'): return {'Account': driver.ACCOUNT}
            if action == ('cloudformation', 'describe-stacks'): return {'Stacks': [{'StackName': stack, 'StackStatus': 'CREATE_COMPLETE', 'Outputs': outputs}]}
            if action == ('cloudformation', 'get-template'): return {'TemplateBody': json.loads(driver.KMS_TEMPLATE.read_text())}
            if action == ('cloudformation', 'list-stack-resources'):
                return {'StackResourceSummaries': [dict(x, PhysicalResourceId=state['physical_key']) if x['LogicalResourceId'] == 'DrillKey' else x for x in physical]}
            if action == ('kms', 'describe-key'): return {'KeyMetadata': {'Arn': key_arn, 'KeyState': state['key_state'], 'KeyManager': 'CUSTOMER', 'KeyUsage': 'ENCRYPT_DECRYPT'}}
            if action == ('sqs', 'get-queue-attributes'): return {'Attributes': {'QueueArn': queue, 'KmsMasterKeyId': state['queue_key'], 'MessageRetentionPeriod': '3600'}}
            if action == ('lambda', 'get-function-url-config'): return {'FunctionUrl': endpoint, 'AuthType': 'NONE'}
            if action == ('sns', 'list-subscriptions-by-topic'): return {'Subscriptions': []}
            raise AssertionError(action)
        self.assertEqual(driver.verified_resources(aws, stack, kms=True), (topic, queue, url, endpoint, key_arn))
        for field, bad in [('key_state', 'Disabled'), ('queue_key', 'other'), ('physical_key', 'other')]:
            previous = state[field]
            state[field] = bad
            with self.assertRaises(RuntimeError): driver.verified_resources(aws, stack, kms=True)
            state[field] = previous
        self.assertFalse(any(call[:2] in (('sns', 'publish'), ('sns', 'subscribe')) for call in calls))

    def test_kms_observer_requires_matching_anchor_and_valid_subprocess_result(self):
        stack = 'posta-sns-dlq-drill-12345678'
        name = f'{stack}-DrillQueue-abc'
        queue = f'arn:aws:sqs:us-east-2:620444453976:{name}'
        url = f'https://sqs.us-east-2.amazonaws.com/620444453976/{name}'
        key = 'arn:aws:kms:us-east-2:620444453976:key/01234567-89ab-cdef-0123-456789abcdef'
        attrs = {'QueueArn': queue, 'KmsMasterKeyId': key, 'MessageRetentionPeriod': '3600', 'CreatedTimestamp': '1700000000'}
        def aws(*args):
            if args[:2] == ('sts', 'get-caller-identity'): return {'Account': driver.ACCOUNT, 'Arn': 'arn:aws:iam::620444453976:root'}
            return {'Attributes': attrs}
        resources = ('topic', queue, url, 'endpoint', key)
        with patch.object(driver.subprocess, 'run', return_value=types.SimpleNamespace(returncode=0, stdout='{"status":"identity_verified"}')) as preflight:
            observer = driver.make_kms_observer(aws, resources, 'test')
        self.assertEqual(json.loads(preflight.call_args.kwargs['input'])['identityOnly'], True)
        with patch.object(driver.subprocess, 'run', return_value=types.SimpleNamespace(returncode=1, stdout='{"status":"inconclusive"}')), self.assertRaises(RuntimeError):
            driver.make_kms_observer(aws, resources, 'test')
        response = types.SimpleNamespace(returncode=0, stdout='{"status":"verified","deletePermitted":false}')
        with patch.object(driver.subprocess, 'run', return_value=response) as run:
            self.assertEqual(observer(topic='topic', marker='marker', message_id='id'), {'status': 'verified', 'deletePermitted': False})
            self.assertEqual(json.loads(run.call_args.kwargs['input'])['anchor']['kmsKeyArn'], key)
        response.stdout = '{"status":"verified","deletePermitted":true}'
        with patch.object(driver.subprocess, 'run', return_value=response), self.assertRaises(RuntimeError):
            observer(topic='topic', marker='marker', message_id='id')
        response.returncode = 1
        response.stdout = '{"status":"inconclusive","deletePermitted":false,"phase":"signature"}'
        with patch.object(driver.subprocess, 'run', return_value=response), self.assertRaises(driver.QueueObservationError) as error:
            observer(topic='topic', marker='marker', message_id='id')
        self.assertEqual(error.exception.phase, 'signature')
        response.stdout = '{"status":"inconclusive","deletePermitted":false,"phase":"secret"}'
        with patch.object(driver.subprocess, 'run', return_value=response), self.assertRaises(driver.QueueObservationError) as error:
            observer(topic='topic', marker='marker', message_id='id')
        self.assertEqual(error.exception.phase, 'unknown')
        attrs['KmsMasterKeyId'] = 'other'
        with self.assertRaises(RuntimeError): driver.make_kms_observer(aws, resources, 'test')

    def test_kms_run_uses_only_observer_and_stops_on_ambiguous_result(self):
        topic, queue, url, endpoint = 'topic', 'queue', 'url', 'endpoint'
        calls = []
        def aws(*args):
            calls.append(args[:2])
            if args[:2] == ('sns', 'subscribe'): return {'SubscriptionArn': topic + ':one'}
            if args[:2] == ('sns', 'get-subscription-attributes'): return {'Attributes': {'PendingConfirmation': 'false', 'TopicArn': topic, 'Endpoint': endpoint, 'RedrivePolicy': json.dumps({'deadLetterTargetArn': queue}), 'DeliveryPolicy': json.dumps(driver.TEST_DELIVERY_POLICY), 'EffectiveDeliveryPolicy': json.dumps(driver.TEST_DELIVERY_POLICY)}}
            if args[:2] == ('sns', 'list-subscriptions-by-topic'): return {'Subscriptions': [{'SubscriptionArn': topic + ':one', 'Endpoint': endpoint, 'Protocol': 'https'}]}
            if args[:2] == ('sns', 'publish'): return {'MessageId': 'id'}
            raise AssertionError(args)
        observations = []
        evidence = []
        def observer(**kwargs):
            observations.append(kwargs)
            return {'status': 'empty' if len(observations) == 1 else 'verified', 'deletePermitted': False}
        result = driver.run(aws, (topic, queue, url, endpoint, 'key'), kms_observer=observer, sleep=lambda _: None, publication_evidence=evidence.append)
        self.assertTrue(result['signature_verified'])
        self.assertEqual(evidence, [{'marker_sha256': driver.hashlib.sha256(observations[0]['marker'].encode()).hexdigest(), 'message_id_sha256': driver.hashlib.sha256(b'id').hexdigest()}])
        self.assertNotIn(observations[0]['marker'], json.dumps(evidence))
        self.assertEqual(len(observations), 2)
        self.assertEqual(observations[0], observations[1])
        self.assertNotIn(('sqs', 'receive-message'), calls)
        stages = []
        with self.assertRaises(RuntimeError):
            driver.run(aws, (topic, queue, url, endpoint, 'key'), kms_observer=lambda **_: {'status': 'inconclusive'}, sleep=lambda _: None, progress=stages.append)
        self.assertEqual(stages, ['subscribe_requested', 'subscription_pending', 'subscription_confirmed', 'publish_requested', 'publish_confirmed', 'queue_observation'])

    def test_invalid_publication_id_does_not_produce_correlating_evidence(self):
        topic, queue, endpoint = 'topic', 'queue', 'endpoint'
        evidence = []
        def aws(*args):
            if args[:2] == ('sns', 'subscribe'): return {'SubscriptionArn': topic + ':one'}
            if args[:2] == ('sns', 'get-subscription-attributes'): return {'Attributes': {'PendingConfirmation': 'false', 'TopicArn': topic, 'Endpoint': endpoint, 'RedrivePolicy': json.dumps({'deadLetterTargetArn': queue}), 'DeliveryPolicy': json.dumps(driver.TEST_DELIVERY_POLICY), 'EffectiveDeliveryPolicy': json.dumps(driver.TEST_DELIVERY_POLICY)}}
            if args[:2] == ('sns', 'list-subscriptions-by-topic'): return {'Subscriptions': [{'SubscriptionArn': topic + ':one', 'Endpoint': endpoint, 'Protocol': 'https'}]}
            if args[:2] == ('sns', 'publish'): return {'MessageId': 'invalid id'}
            raise AssertionError(args)
        with self.assertRaises(RuntimeError):
            driver.run(aws, (topic, queue, 'url', endpoint), sleep=lambda _: None, publication_evidence=evidence.append)
        self.assertEqual(evidence, [])

    def test_inconclusive_cli_reports_fixed_stage_without_error_content(self):
        base = ['sns-dlq-isolated-drill.py', '--profile', 'test', '--stack-name', 'posta-sns-dlq-drill-12345678', '--confirm-synthetic-drill']
        def fail(_aws, _resources, **kwargs):
            kwargs['progress']('publish_requested')
            raise RuntimeError('sensitive-error-content')
        with patch.object(sys, 'argv', base), patch.object(driver, 'make_aws', return_value='aws'), patch.object(driver, 'verified_resources', return_value=('topic', 'queue', 'url', 'endpoint')), patch.object(driver, 'run', side_effect=fail), patch('builtins.print') as output, self.assertRaises(SystemExit):
            driver.main()
        value = json.loads(output.call_args.args[0])
        self.assertEqual(value, {'result':'inconclusive', 'stage':'publish_requested', 'production_connected':False, 'manual_inspection_required':True})
        self.assertNotIn('sensitive-error-content', output.call_args.args[0])

    def test_inconclusive_cli_reports_only_allowed_queue_phase(self):
        base = ['sns-dlq-isolated-drill.py', '--profile', 'test', '--stack-name', 'posta-sns-dlq-drill-12345678', '--confirm-synthetic-drill']
        def fail(_aws, _resources, **kwargs):
            kwargs['publication_evidence']({'marker_sha256': 'a' * 64, 'message_id_sha256': 'b' * 64})
            kwargs['progress']('queue_observation')
            raise driver.QueueObservationError('envelope')
        with patch.object(sys, 'argv', base), patch.object(driver, 'make_aws', return_value='aws'), patch.object(driver, 'verified_resources', return_value=('topic', 'queue', 'url', 'endpoint')), patch.object(driver, 'run', side_effect=fail), patch('builtins.print') as output, self.assertRaises(SystemExit):
            driver.main()
        self.assertEqual(json.loads(output.call_args.args[0])['queue_phase'], 'envelope')
        self.assertEqual(json.loads(output.call_args.args[0])['publication']['marker_sha256'], 'a' * 64)

    def test_queue_observation_accepts_only_fixed_diagnostic_phases(self):
        for phase in ('queue_inspect_before', 'queue_attributes_before', 'queue_receive_request', 'queue_inspect_after', 'queue_attributes_after', 'queue_response'):
            self.assertEqual(driver.QueueObservationError(phase).phase, phase)
        self.assertEqual(driver.QueueObservationError('provider-secret').phase, 'unknown')

    def test_kms_cli_requires_explicit_matching_flags_and_selects_observer(self):
        base = ['sns-dlq-isolated-drill.py', '--profile', 'test', '--stack-name', 'posta-sns-dlq-drill-12345678', '--confirm-synthetic-drill']
        with patch.object(sys, 'argv', base + ['--kms-drill']), patch.object(driver, 'make_aws') as aws_factory, patch('sys.stderr', new_callable=io.StringIO), self.assertRaises(SystemExit):
            driver.main()
        aws_factory.assert_not_called()
        with patch.object(sys, 'argv', base + ['--kms-drill', '--confirm-kms-drill']), patch.object(driver, 'make_aws', return_value='aws'), patch.object(driver, 'verified_resources', return_value=('topic', 'queue', 'url', 'endpoint', 'key')) as inspect, patch.object(driver, 'make_kms_observer', return_value='observer') as observer, patch.object(driver, 'run', return_value={'received': True}) as run, patch('builtins.print'):
            driver.main()
        inspect.assert_called_once_with('aws', 'posta-sns-dlq-drill-12345678', kms=True)
        observer.assert_called_once_with('aws', ('topic', 'queue', 'url', 'endpoint', 'key'), 'test')
        self.assertEqual(run.call_args.kwargs['kms_observer'], 'observer')

    def test_kms_identity_preflight_failure_never_enters_publishing_flow(self):
        base = ['sns-dlq-isolated-drill.py', '--profile', 'test', '--stack-name', 'posta-sns-dlq-drill-12345678', '--confirm-synthetic-drill', '--kms-drill', '--confirm-kms-drill']
        with patch.object(sys, 'argv', base), patch.object(driver, 'make_aws', return_value='aws'), patch.object(driver, 'verified_resources', return_value=('topic', 'queue', 'url', 'endpoint', 'key')), patch.object(driver, 'make_kms_observer', side_effect=RuntimeError('identity mismatch')), patch.object(driver, 'run') as run, patch('builtins.print') as output, self.assertRaises(SystemExit):
            driver.main()
        run.assert_not_called()
        self.assertEqual(json.loads(output.call_args.args[0])['stage'], 'inspection')

    def test_driver_disables_configured_endpoints(self):
        result = types.SimpleNamespace(returncode=0, stdout='{}')
        with patch.dict(os.environ, {'AWS_ENDPOINT_URL': 'https://invalid.example', 'AWS_ENDPOINT_URL_SNS': 'https://invalid.example', 'AWS_CA_BUNDLE': '/tmp/unknown'}, clear=False), patch.object(driver.subprocess, 'run', return_value=result) as subprocess_run:
            driver.make_aws('test')('sts', 'get-caller-identity')
            env = subprocess_run.call_args.kwargs['env']
            self.assertNotIn('AWS_ENDPOINT_URL', env)
            self.assertNotIn('AWS_ENDPOINT_URL_SNS', env)
            self.assertNotIn('AWS_CA_BUNDLE', env)
            self.assertEqual(env['AWS_IGNORE_CONFIGURED_ENDPOINT_URLS'], 'true')
            self.assertEqual(env['AWS_MAX_ATTEMPTS'], '1')

    def test_session_credentials_do_not_inherit_a_selected_profile(self):
        result = types.SimpleNamespace(returncode=0, stdout='{}')
        with patch.dict(os.environ, {'AWS_PROFILE': 'other', 'AWS_DEFAULT_PROFILE': 'other'}, clear=False), patch.object(driver.subprocess, 'run', return_value=result) as subprocess_run:
            driver.make_aws(None)('sts', 'get-caller-identity')
            args, kwargs = subprocess_run.call_args
            self.assertNotIn('--profile', args[0])
            self.assertNotIn('AWS_PROFILE', kwargs['env'])
            self.assertNotIn('AWS_DEFAULT_PROFILE', kwargs['env'])


if __name__ == '__main__':
    unittest.main()
