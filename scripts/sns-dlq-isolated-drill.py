#!/usr/bin/env python3
"""Run one synthetic SNS->HTTPS failure experiment against a verified test stack.

This does not create/delete the stack, remove messages, send email, or touch a
Posta subscription. It can create a subscription and publish one synthetic
message: do not invoke without explicit authorization. Ambiguous writes require
manual investigation; never repeat automatically. See the companion QA record.
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import time
import uuid
from pathlib import Path

ACCOUNT = '620444453976'
REGION = 'us-east-2'
ROOT = Path(__file__).resolve().parent.parent
TEMPLATE = ROOT / 'infra/aws/candidates/sns-dlq-isolated-drill.json'
KMS_TEMPLATE = ROOT / 'infra/aws/candidates/sns-dlq-kms-isolated-drill.json'
STACK = re.compile(r'^posta-sns-dlq-drill-[a-z0-9]{8,24}$')
# Test subscription only: initial delivery plus two retries targeted at five
# seconds each. SNS may jitter delivery; 240 seconds is an observation limit,
# not a guarantee of redrive or permission to publish again.
TEST_RETRY = {'minDelayTarget': 5, 'maxDelayTarget': 5, 'numRetries': 2,
              'numNoDelayRetries': 0, 'numMinDelayRetries': 0,
              'numMaxDelayRetries': 0, 'backoffFunction': 'linear'}
TEST_DELIVERY_POLICY = {'healthyRetryPolicy': TEST_RETRY}
OBSERVATION_SECONDS = 240
OBSERVATION_PHASES = frozenset(('input', 'identity', 'receiver_setup', 'queue_receive', 'queue_inspect_before', 'queue_attributes_before', 'queue_receive_request', 'queue_inspect_after', 'queue_attributes_after', 'queue_response', 'envelope', 'signature'))


class QueueObservationError(RuntimeError):
    def __init__(self, phase):
        super().__init__('queue observation outcome unknown')
        self.phase = phase if isinstance(phase, str) and phase in OBSERVATION_PHASES else 'unknown'


def delivery_policy_matches(raw):
    policy = json.loads(raw)
    if not isinstance(policy, dict):
        return False
    allowed = {'healthyRetryPolicy', 'sicklyRetryPolicy', 'throttlePolicy', 'requestPolicy', 'guaranteed'}
    if set(policy) - allowed or any(policy.get(k) is not None for k in ('sicklyRetryPolicy', 'throttlePolicy', 'requestPolicy')):
        return False
    if 'guaranteed' in policy and policy['guaranteed'] is not False:
        return False
    retry = policy.get('healthyRetryPolicy')
    return isinstance(retry, dict) and set(retry) == set(TEST_RETRY) and all(type(retry[k]) is type(v) and retry[k] == v for k, v in TEST_RETRY.items())


def make_aws(profile):
    if profile is not None and not re.fullmatch(r'[A-Za-z0-9_.-]{1,128}', profile):
        raise ValueError('invalid profile')
    env = {key: value for key, value in os.environ.items() if not key.startswith('AWS_ENDPOINT_URL') and key != 'AWS_CA_BUNDLE'}
    if profile is None:
        env.pop('AWS_PROFILE', None)
        env.pop('AWS_DEFAULT_PROFILE', None)
    env.update({'AWS_MAX_ATTEMPTS': '1', 'AWS_RETRY_MODE': 'standard', 'AWS_PAGER': '', 'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS': 'true'})
    def invoke(*args):
        command = ['aws', *args, *([] if profile is None else ['--profile', profile]), '--region', REGION, '--output', 'json', '--no-cli-pager']
        result = subprocess.run(command, env=env, text=True, capture_output=True, timeout=35, check=False)
        if result.returncode != 0:
            raise RuntimeError('AWS request failed or outcome unknown')
        return json.loads(result.stdout or '{}')
    return invoke


def verified_resources(aws, stack_name, *, kms=False):
    if not STACK.fullmatch(stack_name):
        raise ValueError('invalid test stack name')
    if aws('sts', 'get-caller-identity').get('Account') != ACCOUNT:
        raise RuntimeError('wrong account')
    stacks = aws('cloudformation', 'describe-stacks', '--stack-name', stack_name).get('Stacks', [])
    if len(stacks) != 1 or stacks[0].get('StackStatus') != 'CREATE_COMPLETE' or stacks[0].get('StackName') != stack_name:
        raise RuntimeError('test stack unavailable')
    actual = aws('cloudformation', 'get-template', '--stack-name', stack_name, '--template-stage', 'Original').get('TemplateBody')
    if isinstance(actual, str):
        actual = json.loads(actual)
    if actual != json.loads((KMS_TEMPLATE if kms else TEMPLATE).read_text()):
        raise RuntimeError('test template mismatch')
    outputs = {item['OutputKey']: item['OutputValue'] for item in stacks[0].get('Outputs', [])}
    expected_outputs = {'TopicArn', 'QueueArn', 'QueueUrl', 'Endpoint'} | ({'KeyArn'} if kms else set())
    if set(outputs) != expected_outputs:
        raise RuntimeError('test outputs unavailable')
    physical = {item['LogicalResourceId']: item['PhysicalResourceId'] for item in aws('cloudformation', 'list-stack-resources', '--stack-name', stack_name).get('StackResourceSummaries', []) if item.get('ResourceStatus') == 'CREATE_COMPLETE'}
    topic, queue, url, endpoint = (outputs[key] for key in ('TopicArn', 'QueueArn', 'QueueUrl', 'Endpoint'))
    if topic != physical.get('DrillTopic') or url != physical.get('DrillQueue') or not topic.startswith(f'arn:aws:sns:{REGION}:{ACCOUNT}:{stack_name}-'):
        raise RuntimeError('test resource mismatch')
    if not url.startswith(f'https://sqs.{REGION}.amazonaws.com/{ACCOUNT}/{stack_name}-') or queue != f'arn:aws:sqs:{REGION}:{ACCOUNT}:{url.rsplit("/", 1)[-1]}':
        raise RuntimeError('test queue mismatch')
    if kms:
        key_arn = outputs['KeyArn']
        match = re.fullmatch(rf'arn:aws:kms:{REGION}:{ACCOUNT}:key/([a-f0-9]{{8}}-[a-f0-9]{{4}}-[a-f0-9]{{4}}-[a-f0-9]{{4}}-[a-f0-9]{{12}})', key_arn)
        if not match or physical.get('DrillKey') not in (match.group(1), key_arn):
            raise RuntimeError('test key mismatch')
        key = aws('kms', 'describe-key', '--key-id', key_arn).get('KeyMetadata', {})
        attrs = aws('sqs', 'get-queue-attributes', '--queue-url', url, '--attribute-names', 'QueueArn', 'KmsMasterKeyId', 'MessageRetentionPeriod').get('Attributes', {})
        if key.get('Arn') != key_arn or key.get('KeyState') != 'Enabled' or key.get('KeyManager') != 'CUSTOMER' or key.get('KeyUsage') != 'ENCRYPT_DECRYPT' or attrs.get('QueueArn') != queue or attrs.get('KmsMasterKeyId') != key_arn or attrs.get('MessageRetentionPeriod') != '3600':
            raise RuntimeError('test encryption unavailable')
    if not re.fullmatch(r'https://[a-z0-9]+\.lambda-url\.us-east-2\.on\.aws/', endpoint):
        raise RuntimeError('test endpoint mismatch')
    attributes = aws('lambda', 'get-function-url-config', '--function-name', physical.get('DrillFunction', ''))
    if attributes.get('FunctionUrl') != endpoint or attributes.get('AuthType') != 'NONE':
        raise RuntimeError('test endpoint mismatch')
    if aws('sns', 'list-subscriptions-by-topic', '--topic-arn', topic).get('Subscriptions'):
        raise RuntimeError('test topic not empty')
    return (topic, queue, url, endpoint, key_arn) if kms else (topic, queue, url, endpoint)


def make_kms_observer(aws, resources, profile):
    if profile is not None and not re.fullmatch(r'[A-Za-z0-9_.-]{1,128}', profile):
        raise ValueError('invalid profile')
    _, queue, url, _, expected_key = resources
    identity = aws('sts', 'get-caller-identity')
    expected_identity = identity.get('Arn')
    if identity.get('Account') != ACCOUNT or not isinstance(expected_identity, str) or not re.fullmatch(rf'arn:aws:(?:iam|sts)::{ACCOUNT}:[A-Za-z0-9+=,.@_:/-]{{1,512}}', expected_identity):
        raise RuntimeError('test identity unavailable')
    attrs = aws('sqs', 'get-queue-attributes', '--queue-url', url, '--attribute-names', 'QueueArn', 'CreatedTimestamp', 'KmsMasterKeyId', 'MessageRetentionPeriod').get('Attributes', {})
    key = attrs.get('KmsMasterKeyId', '')
    created = attrs.get('CreatedTimestamp', '')
    if attrs.get('QueueArn') != queue or key != expected_key or attrs.get('MessageRetentionPeriod') != '3600' or not re.fullmatch(r'[1-9][0-9]{0,11}', created) or not re.fullmatch(rf'arn:aws:kms:{REGION}:{ACCOUNT}:key/[a-f0-9]{{8}}-[a-f0-9]{{4}}-[a-f0-9]{{4}}-[a-f0-9]{{4}}-[a-f0-9]{{12}}', key):
        raise RuntimeError('test queue anchor unavailable')
    anchor = {'account': ACCOUNT, 'region': REGION, 'name': url.rsplit('/', 1)[-1], 'createdTimestamp': created, 'kmsKeyArn': key, 'retentionSeconds': '3600'}
    forbidden = ('NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'AWS_CA_BUNDLE')
    env = {k: v for k, v in os.environ.items() if k not in forbidden and not k.startswith('AWS_ENDPOINT_URL')}
    if profile is None:
        env.pop('AWS_PROFILE', None)
        env.pop('AWS_DEFAULT_PROFILE', None)
    env.update({'AWS_MAX_ATTEMPTS': '1', 'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS': 'true'})
    preflight = subprocess.run(['node', str(ROOT / 'scripts/run-sns-dlq-kms-observe.mjs')], input=json.dumps({'profile': profile, 'expectedIdentity': expected_identity, 'identityOnly': True}), text=True, capture_output=True, timeout=35, check=False, env=env)
    if preflight.returncode != 0 or json.loads(preflight.stdout) != {'status': 'identity_verified'}:
        raise RuntimeError('SDK identity unavailable before subscription')
    def observe(*, topic, marker, message_id):
        payload = {'profile': profile, 'anchor': anchor, 'topic': topic, 'marker': marker, 'messageId': message_id, 'expectedIdentity': expected_identity}
        proc = subprocess.run(['node', str(ROOT / 'scripts/run-sns-dlq-kms-observe.mjs')], input=json.dumps(payload), text=True, capture_output=True, timeout=35, check=False, env=env)
        if proc.returncode != 0:
            try:
                diagnostic = json.loads(proc.stdout)
                phase = diagnostic.get('phase') if isinstance(diagnostic, dict) and set(diagnostic) == {'status', 'deletePermitted', 'phase'} and diagnostic.get('status') == 'inconclusive' and diagnostic.get('deletePermitted') is False else None
            except (TypeError, ValueError):
                phase = None
            raise QueueObservationError(phase)
        result = json.loads(proc.stdout)
        if not valid_observation(result):
            raise RuntimeError('queue observation outcome unknown')
        return result
    return observe


def valid_observation(result):
    return isinstance(result, dict) and set(result) == {'status', 'deletePermitted'} and result.get('status') in ('empty', 'verified') and result.get('deletePermitted') is False


def run(aws, resources, *, sleep=time.sleep, monotonic=time.monotonic, signature_verifier=None, kms_observer=None, progress=lambda _stage: None, publication_evidence=lambda _evidence: None):
    topic, queue, url, endpoint = resources[:4]
    # Only one call to each mutating API. A timeout after dispatch is ambiguous;
    # the operator must inspect the synthetic stack before any new attempt.
    progress('subscribe_requested')
    response = aws('sns', 'subscribe', '--topic-arn', topic, '--protocol', 'https', '--notification-endpoint', endpoint,
                   '--return-subscription-arn', '--attributes', json.dumps({'RedrivePolicy': json.dumps({'deadLetterTargetArn': queue}), 'DeliveryPolicy': json.dumps(TEST_DELIVERY_POLICY)}))
    subscription = response.get('SubscriptionArn', '')
    if not subscription.startswith(topic + ':'):
        raise RuntimeError('subscription outcome unknown')
    progress('subscription_pending')
    deadline = monotonic() + 120
    while monotonic() < deadline:
        attributes = aws('sns', 'get-subscription-attributes', '--subscription-arn', subscription).get('Attributes', {})
        if attributes.get('PendingConfirmation') == 'false':
            effective = json.loads(attributes.get('EffectiveDeliveryPolicy', '{}')).get('healthyRetryPolicy', {})
            if attributes.get('TopicArn') != topic or attributes.get('Endpoint') != endpoint or json.loads(attributes.get('RedrivePolicy', '{}')).get('deadLetterTargetArn') != queue or not delivery_policy_matches(attributes.get('DeliveryPolicy', '{}')) or any(type(effective.get(key)) is not type(value) or effective.get(key) != value for key, value in TEST_RETRY.items()):
                raise RuntimeError('subscription attributes mismatch')
            break
        sleep(2)
    else:
        raise RuntimeError('subscription confirmation unavailable')
    progress('subscription_confirmed')
    subscriptions = aws('sns', 'list-subscriptions-by-topic', '--topic-arn', topic).get('Subscriptions', [])
    if len(subscriptions) != 1 or subscriptions[0].get('SubscriptionArn') != subscription or subscriptions[0].get('Endpoint') != endpoint or subscriptions[0].get('Protocol') != 'https':
        raise RuntimeError('test topic changed; no publish')
    marker = f'POSTA_SYNTHETIC_DLQ_DRILL_{uuid.uuid4().hex}'
    progress('publish_requested')
    published = aws('sns', 'publish', '--topic-arn', topic, '--message', marker).get('MessageId')
    if not isinstance(published, str) or not re.fullmatch(r'[A-Za-z0-9-]{1,128}', published):
        raise RuntimeError('publish outcome unknown')
    # The values are generated by this synthetic run and never printed. Their
    # digests let an operator correlate a later read after an ambiguous failure.
    publication_evidence({'marker_sha256': hashlib.sha256(marker.encode('utf-8')).hexdigest(),
                          'message_id_sha256': hashlib.sha256(published.encode('utf-8')).hexdigest()})
    progress('publish_confirmed')
    deadline = monotonic() + OBSERVATION_SECONDS
    while monotonic() < deadline:
        if kms_observer is not None:
            progress('queue_observation')
            result = kms_observer(topic=topic, marker=marker, message_id=published)
            if not valid_observation(result):
                raise RuntimeError('queue observation requires reconciliation')
            if result['status'] == 'verified':
                return {'subscription_confirmed': True, 'synthetic_published': True, 'received': True,
                        'signature_verified': True, 'message_deleted': False, 'production_connected': False}
            sleep(1)
            continue
        messages = aws('sqs', 'receive-message', '--queue-url', url, '--max-number-of-messages', '1', '--wait-time-seconds', '20', '--visibility-timeout', '60').get('Messages', [])
        if messages:
            if len(messages) != 1 or not isinstance(messages[0].get('Body'), str):
                raise RuntimeError('unexpected queue result')
            body = messages[0]['Body']
            try:
                parsed = json.loads(body)
            except json.JSONDecodeError:
                parsed = None
            contains_marker = body == marker or (isinstance(parsed, dict) and parsed.get('Message') == marker)
            verification = 'not_attempted'
            if signature_verifier is not None and contains_marker and isinstance(parsed, dict) and parsed.get('TopicArn') == topic and parsed.get('MessageId') == published:
                try:
                    verifier_env = {key: value for key, value in os.environ.items() if key not in ('NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy')}
                    process = subprocess.run(['node', signature_verifier], input=json.dumps({'topic': topic, 'envelope': parsed}), text=True, capture_output=True, timeout=15, check=False, env=verifier_env)
                    result = json.loads(process.stdout) if process.returncode == 0 else {}
                    if result.get('signature_verification') in ('valid', 'invalid', 'unavailable'):
                        verification = result['signature_verification']
                except (OSError, ValueError, subprocess.SubprocessError):
                    verification = 'unavailable'
            return {'subscription_confirmed': True, 'synthetic_published': True, 'received': True,
                    'marker_matches': contains_marker,
                    'raw_marker': body == marker, 'json_object': isinstance(parsed, dict),
                    'known_fields_present': [key for key in ('Type', 'MessageId', 'TopicArn', 'Message', 'Timestamp', 'SignatureVersion', 'Signature', 'SigningCertURL') if isinstance(parsed, dict) and key in parsed],
                    'other_field_count': sum(key not in ('Type', 'MessageId', 'TopicArn', 'Message', 'Timestamp', 'SignatureVersion', 'Signature', 'SigningCertURL') for key in parsed) if isinstance(parsed, dict) else 0,
                    'topic_matches': isinstance(parsed, dict) and parsed.get('TopicArn') == topic,
                    'message_id_matches': isinstance(parsed, dict) and parsed.get('MessageId') == published,
                    'signature_fields_present': isinstance(parsed, dict) and all(isinstance(parsed.get(k), str) and bool(parsed[k]) for k in ('Signature', 'SignatureVersion', 'SigningCertURL')),
                    'signature_verified': verification == 'valid', 'signature_verification': verification, 'message_deleted': False, 'production_connected': False}
        sleep(1)
    raise RuntimeError('queue observation unavailable')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    credentials = parser.add_mutually_exclusive_group(required=True)
    credentials.add_argument('--profile')
    credentials.add_argument('--use-session-credentials', action='store_true', help='use the current AWS session, after STS account verification')
    parser.add_argument('--stack-name', required=True)
    parser.add_argument('--confirm-synthetic-drill', action='store_true')
    parser.add_argument('--signature-verifier', help='locally reviewed Node verifier bundle')
    parser.add_argument('--kms-drill', action='store_true', help='use the separate encrypted test stack and SDK observer')
    parser.add_argument('--confirm-kms-drill', action='store_true', help='confirm that the KMS key has a mandatory deletion waiting period')
    args = parser.parse_args()
    if not args.confirm_synthetic_drill:
        parser.error('explicit synthetic drill flag required')
    if args.kms_drill != args.confirm_kms_drill or (args.kms_drill and args.signature_verifier):
        parser.error('KMS drill requires both KMS flags and uses its own verifier')
    state = {'stage': 'inspection'}
    try:
        aws = make_aws(args.profile)
        resources = verified_resources(aws, args.stack_name, kms=args.kms_drill)
        observer = make_kms_observer(aws, resources, args.profile) if args.kms_drill else None
        print(json.dumps(run(aws, resources, signature_verifier=args.signature_verifier, kms_observer=observer, progress=lambda stage: state.update(stage=stage), publication_evidence=lambda evidence: state.update(publication=evidence)), sort_keys=True))
    except QueueObservationError as error:
        print(json.dumps({'result': 'inconclusive', 'stage': state['stage'], 'queue_phase': error.phase, 'production_connected': False, 'manual_inspection_required': True, **({'publication': state['publication']} if 'publication' in state else {})}))
        raise SystemExit(1)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError, json.JSONDecodeError):
        print(json.dumps({'result': 'inconclusive', 'stage': state['stage'], 'production_connected': False, 'manual_inspection_required': True, **({'publication': state['publication']} if 'publication' in state else {})}))
        raise SystemExit(1)


if __name__ == '__main__':
    main()
