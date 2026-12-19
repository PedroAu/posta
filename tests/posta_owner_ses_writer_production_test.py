"""0.2.1 lot S3: production entry of the owner SES TLS writer (inert until S4).

Pure contract checks run everywhere. The end-to-end harness with the real S2
Node handoff, a local TLS server and the test-double veto owner runs only on
Linux (tests/linux/owner_ses_writer_production.py, Docker in the lab).
"""
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'scripts/posta_owner_ses_tls_writer.py'
HARNESS = ROOT / 'tests/linux/owner_ses_writer_production.py'
SPEC = importlib.util.spec_from_file_location('posta_owner_ses_tls_writer_s3_under_test', SCRIPT)
WRITER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WRITER)
NAME = 'email.us-east-2.amazonaws.com'
LINUX = sys.platform == 'linux'
OWNER, FROM = 'owner@example.invalid', 'sender@example.invalid'
APP_URL, CONFIGURATION_SET = 'https://posta.example.invalid', 'owner-test'
JOB_ID, ATTEMPT_ID = '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'
TOKEN = 'ab' * 32  # randomBytes(32).toString('hex'), as every Node producer makes it
POLICY = (APP_URL, CONFIGURATION_SET, {'jobId': JOB_ID, 'attemptId': ATTEMPT_ID})
SIGNER = ROOT / 'server/intake/owner-ses-signed-request.mjs'
# Pinned body produced by the real S2 signer (buildOwnerSesSendEmailRequest in
# server/intake/owner-ses-signed-request.mjs) for the fixture job: owner,
# sender, reply-to and configuration set as in tests/helpers/owner-ses-v11-child.mjs.
NODE_BODY = ('{"FromEmailAddress":"sender@example.invalid","Destination":{"ToAddresses":["owner@example.invalid"]},'
             '"ReplyToAddresses":["sender@example.invalid"],"ConfigurationSetName":"owner-test",'
             '"EmailTags":[{"Name":"posta_job","Value":"11111111-1111-4111-8111-111111111111"},'
             '{"Name":"posta_attempt","Value":"22222222-2222-4222-8222-222222222222"}],'
             '"Content":{"Simple":{"Subject":{"Data":"Teste","Charset":"UTF-8"},'
             '"Body":{"Html":{"Data":"<p>Ol\u00e1</p>","Charset":"UTF-8"}},'
             '"Headers":[{"Name":"List-Unsubscribe","Value":"<https://posta.example.invalid/u/' + TOKEN + '/one-click>"},'
             '{"Name":"List-Unsubscribe-Post","Value":"List-Unsubscribe=One-Click"}]}}}').encode('utf-8')
NODE_SIGN = r"""
const [url, owner, sender, token] = process.argv.slice(1);
const { buildOwnerSesSendEmailRequest } = await import(url);
const bytes = buildOwnerSesSendEmailRequest({
  region: 'us-east-2',
  credentials: { accessKeyId: 'ASIA' + 'A'.repeat(16), secretAccessKey: 'A'.repeat(40), sessionToken: 'syntheticOnly' },
  owner, sender, configurationSet: 'owner-test', appUrl: 'https://posta.example.invalid',
  job: { mode: 'ses-test', email: owner, id: '11111111-1111-4111-8111-111111111111', token,
         subject: 'Teste', html: '<p>Olá</p>', sender: JSON.stringify({ name: 'Empresa', address: sender }),
         reply_to: sender },
  attemptId: '22222222-2222-4222-8222-222222222222', now: new Date('2026-12-19T00:00:00Z'),
});
process.stdout.write(bytes.toString('base64'));
"""


def body_with(change):
    """NODE_BODY parsed, changed in place by `change`, serialized like JSON.stringify."""
    value = json.loads(NODE_BODY)
    change(value)
    return json.dumps(value, separators=(',', ':'), ensure_ascii=False).encode('utf-8')


def signed_request(body=NODE_BODY, extra=b''):
    return (WRITER.PATH + b'host: ' + NAME.encode() + b'\r\ncontent-type: application/json\r\n'
            b'content-length: ' + str(len(body)).encode() + b'\r\n'
            b'x-amz-content-sha256: ' + hashlib.sha256(body).hexdigest().encode() + b'\r\n'
            b'x-amz-date: 20261219T000000Z\r\n'
            b'authorization: AWS4-HMAC-SHA256 Credential=ASIAAAAAAAAAAAAAAAAA/20261219/us-east-2/ses/aws4_request, '
            b'SignedHeaders=content-length;content-type;host;x-amz-content-sha256;x-amz-date, Signature=' +
            b'0' * 64 + b'\r\n' + extra + b'connection: close\r\n\r\n' + body)


def frame(request=None, **override):
    request = signed_request() if request is None else request
    header = {'protocol': WRITER.HANDOFF, 'installationId': 'fixture', 'generationId': 'generation',
              'epochId': 'epoch', 'attemptId': ATTEMPT_ID, 'jobId': JOB_ID,
              'requestSha256': hashlib.sha256(request).hexdigest()}
    header.update(override)
    return json.dumps(header, separators=(',', ':')).encode() + b'\n' + request


def config(**override):
    value = {'protocol': WRITER.CONFIG_PROTOCOL, 'serverName': NAME, 'port': 443,
             'endpoint': '52.94.0.10', 'pinnedAddresses': ['52.94.0.10', '52.94.0.11'],
             'arbitrationPath': WRITER.PRODUCTION_ARBITRATION, 'sender': {'uid': 990, 'gid': 990},
             'ownerAddress': OWNER, 'fromAddress': FROM, 'appUrl': APP_URL,
             'configurationSetName': CONFIGURATION_SET, 'budgetMs': 3000, 'responseBudgetMs': 10000}
    value.update(override)
    return json.dumps(value, separators=(',', ':')).encode()


def response(status=200, body=b'{"MessageId":"0100018c-aaaa-bbbb-cccc-000000000000-000000"}', headers=None):
    lines = [b'HTTP/1.1 %d OK' % status, b'x-amzn-requestid: 11111111-2222-3333-4444-555555555555',
             b'content-type: application/json']
    lines += headers if headers is not None else [b'content-length: %d' % len(body)]
    return b'\r\n'.join(lines) + b'\r\n\r\n' + body


class ProductionHandoffTest(unittest.TestCase):
    def test_accepts_the_s2_signed_request_shape(self):
        identity, request = WRITER.parse_production_handoff(frame(), NAME, OWNER, FROM, *POLICY[:2])
        self.assertEqual(identity['attemptId'], ATTEMPT_ID)
        self.assertIn(b'x-amz-content-sha256', request)

    def test_refuses_header_injection_and_unbound_payload_hash(self):
        request = signed_request()
        cases = {
            'bare-lf-in-value': signed_request(extra=b'x-amz-meta: a\nx-evil: 1\r\n'),
            'bare-cr-in-value': signed_request(extra=b'x-amz-meta: a\rx-evil: 1\r\n'),
            'nul-in-value': signed_request(extra=b'x-amz-meta: a\0b\r\n'),
            'space-in-name': signed_request(extra=b'x amz: a\r\n'),
            'obs-fold': signed_request(extra=b'x-amz-meta: a\r\n b\r\n'),
            'empty-name': signed_request(extra=b': a\r\n'),
            'no-payload-hash': request.replace(b'x-amz-content-sha256', b'x-amz-content-sha255'),
            'wrong-payload-hash': request.replace(hashlib.sha256(request.partition(b'\r\n\r\n')[2]).hexdigest().encode(), b'0' * 64),
            'no-authorization': request.replace(b'authorization: AWS4-HMAC-SHA256', b'x-authorization: AWS4-HMAC-SHA256'),
            'request-line-suffix': request.replace(b'HTTP/1.1\r\n', b'HTTP/1.1 \r\n', 1),
        }
        for name, value in cases.items():
            with self.subTest(name=name), self.assertRaises((WRITER.Unavailable, ValueError)):
                WRITER.parse_production_handoff(frame(value), NAME, OWNER, FROM, *POLICY[:2])

    def test_the_genuine_node_signer_body_is_accepted(self):
        if not shutil.which('node'):
            self.skipTest('node not installed: the pinned NODE_BODY fixture still covers the shape')
        run = subprocess.run([shutil.which('node'), '--input-type=module', '-e', NODE_SIGN, SIGNER.as_uri(),
                              OWNER, FROM, TOKEN], capture_output=True, text=True, timeout=30,
                             env={'PATH': '/usr/bin:/bin'})
        self.assertEqual(run.returncode, 0, run.stderr)
        request = base64.b64decode(run.stdout)
        self.assertEqual(request.partition(b'\r\n\r\n')[2], NODE_BODY)  # The pinned fixture is current.
        identity, parsed = WRITER.parse_production_handoff(frame(request), NAME, OWNER, FROM, *POLICY[:2])
        self.assertEqual(parsed, request)
        for owner, sender in (('Owner@example.invalid', FROM), (OWNER, 'Sender@example.invalid'),
                              ('other@example.invalid', FROM)):
            with self.subTest(owner=owner, sender=sender), self.assertRaises(WRITER.Refused) as caught:
                WRITER.parse_production_handoff(frame(request), NAME, owner, sender, *POLICY[:2])
            self.assertEqual(caught.exception.reason, 'recipient')

    def test_crlf_injection_is_refused_by_the_shared_e2_parser_too(self):
        with self.assertRaises(WRITER.Unavailable):
            WRITER.parse_handoff(frame(signed_request(extra=b'x-amz-meta: a\nx-evil: 1\r\n')), NAME)


def without(name):
    return lambda value: value.pop(name)


def setter(path, item):
    def change(value):
        for key in path[:-1]:
            value = value[key]
        value[path[-1]] = item
    return change


REFUSED_BODIES = {
    'multi-to': body_with(setter(('Destination', 'ToAddresses'), [OWNER, 'other@example.invalid'])),
    'owner-twice': body_with(setter(('Destination', 'ToAddresses'), [OWNER, OWNER])),
    'no-to': body_with(setter(('Destination', 'ToAddresses'), [])),
    'to-string': body_with(setter(('Destination', 'ToAddresses'), OWNER)),
    'wrong-to': body_with(setter(('Destination', 'ToAddresses'), ['other@example.invalid'])),
    'case-to-local': body_with(setter(('Destination', 'ToAddresses'), ['Owner@example.invalid'])),
    'case-to-domain': body_with(setter(('Destination', 'ToAddresses'), ['owner@EXAMPLE.invalid'])),
    'cc': body_with(setter(('Destination', 'CcAddresses'), ['other@example.invalid'])),
    'cc-empty': body_with(setter(('Destination', 'CcAddresses'), [])),
    'bcc': body_with(setter(('Destination', 'BccAddresses'), ['other@example.invalid'])),
    'bcc-empty': body_with(setter(('Destination', 'BccAddresses'), [])),
    'no-destination': body_with(without('Destination')),
    'wrong-from': body_with(setter(('FromEmailAddress',), 'other@example.invalid')),
    'case-from': body_with(setter(('FromEmailAddress',), 'Sender@example.invalid')),
    'display-from': body_with(setter(('FromEmailAddress',), 'Empresa <sender@example.invalid>')),
    'list-management': body_with(setter(('ListManagementOptions',), {'ContactListName': 'x'})),
    'feedback-forwarding': body_with(setter(('FeedbackForwardingEmailAddress',), 'other@example.invalid')),
    'two-reply-to': body_with(setter(('ReplyToAddresses',), [FROM, 'other@example.invalid'])),
    'raw-content': body_with(setter(('Content',), {'Raw': {'Data': 'QmNjOiBvdGhlckBleGFtcGxlLmludmFsaWQ='}})),
    'template-content': body_with(setter(('Content',), {'Template': {'TemplateName': 't'}})),
    'bcc-header': body_with(lambda value: value['Content']['Simple']['Headers'].append(
        {'Name': 'Bcc', 'Value': 'other@example.invalid'})),
    'reordered': json.dumps({'Destination': {'ToAddresses': [OWNER]}, **{k: v for k, v in json.loads(NODE_BODY).items()
                                                                       if k != 'Destination'}},
                            separators=(',', ':'), ensure_ascii=False).encode(),
    'duplicate-to': NODE_BODY.replace(b'{"ToAddresses":["owner@example.invalid"]}',
                                      b'{"ToAddresses":["owner@example.invalid"],"ToAddresses":["other@example.invalid"]}'),
    'duplicate-from': NODE_BODY.replace(b'"FromEmailAddress":"sender@example.invalid",',
                                        b'"FromEmailAddress":"other@example.invalid","FromEmailAddress":"sender@example.invalid",'),
    'array': b'[' + NODE_BODY + b']',
    'string': b'"owner@example.invalid"',
    'nan': NODE_BODY.replace(b'"owner-test"', b'NaN'),
    'not-utf8': NODE_BODY.replace(b'Ol\xc3\xa1', b'Ol\xe1'),
}


class RecipientPolicyTest(unittest.TestCase):
    def test_the_pinned_node_body_is_accepted(self):
        WRITER.check_body(NODE_BODY, OWNER, FROM, *POLICY)
        # The optional keys may be absent, as JSON.stringify drops undefined values.
        WRITER.check_body(body_with(lambda v: (v.pop('ReplyToAddresses'), v.pop('ConfigurationSetName'))),
                          OWNER, FROM, APP_URL, None, POLICY[2])

    def test_configuration_set_is_present_exactly_when_configured_with_the_configured_value(self):
        identity = POLICY[2]
        no_set = body_with(without('ConfigurationSetName'))
        cases = {
            'present-when-unconfigured': (NODE_BODY, None),
            'different-value': (body_with(setter(('ConfigurationSetName',), 'other-set')), CONFIGURATION_SET),
            'case-differs': (body_with(setter(('ConfigurationSetName',), 'Owner-Test')), CONFIGURATION_SET),
            'missing-when-configured': (no_set, CONFIGURATION_SET),
            'empty-when-unconfigured': (body_with(setter(('ConfigurationSetName',), '')), None),
            'non-string': (body_with(setter(('ConfigurationSetName',), None)), None),
        }
        for name, (body, configured) in cases.items():
            with self.subTest(name=name), self.assertRaises(WRITER.Refused) as caught:
                WRITER.check_body(body, OWNER, FROM, APP_URL, configured, identity)
            self.assertEqual(caught.exception.reason, 'recipient')
        WRITER.check_body(no_set, OWNER, FROM, APP_URL, None, identity)

    def test_tags_must_equal_the_handoff_job_and_attempt(self):
        for name, identity in {'job': {'jobId': 'other', 'attemptId': ATTEMPT_ID},
                               'attempt': {'jobId': JOB_ID, 'attemptId': 'other'},
                               'swapped': {'jobId': ATTEMPT_ID, 'attemptId': JOB_ID}}.items():
            with self.subTest(name=name), self.assertRaises(WRITER.Refused) as caught:
                WRITER.parse_production_handoff(frame(**identity), NAME, OWNER, FROM, *POLICY[:2])
            self.assertEqual(caught.exception.reason, 'recipient')

    def test_header_bound_strings_refuse_control_characters_but_the_html_is_free_text(self):
        controls = {'cr': '\r', 'lf': '\n', 'crlf': '\r\n', 'nul': '\x00', 'tab': '\t', 'del': '\x7f',
                    'c1': '\x85', 'u2028': '\u2028', 'u2029': '\u2029', 'rlo': '\u202e',
                    'zwsp': '\u200b', 'bom': '\ufeff', 'lrm': '\u200e'}
        for label, char in controls.items():
            for where, path in {'subject': ('Content', 'Simple', 'Subject', 'Data'),
                                'subject-charset': ('Content', 'Simple', 'Subject', 'Charset'),
                                'reply-to': ('ReplyToAddresses',)}.items():
                def change(value, path=path, char=char):
                    node = value
                    for key in path[:-1]:
                        node = node[key]
                    if path[-1] == 'ReplyToAddresses':
                        node[path[-1]] = [FROM + char]
                    else:
                        node[path[-1]] += char
                with self.subTest(label=label, where=where), self.assertRaises(WRITER.Refused) as caught:
                    WRITER.check_body(body_with(change), OWNER, FROM, *POLICY)
                self.assertEqual(caught.exception.reason, 'recipient')
        for label, char in controls.items():
            for index in (0, 1):
                with self.subTest(label=label, header=index), self.assertRaises(WRITER.Refused):
                    WRITER.check_body(body_with(lambda v: v['Content']['Simple']['Headers'][index].__setitem__(
                        'Value', v['Content']['Simple']['Headers'][index]['Value'] + char)), OWNER, FROM, *POLICY)
            for tag in (0, 1):
                bad = {'jobId': JOB_ID + char, 'attemptId': ATTEMPT_ID + char}
                with self.subTest(label=label, tag=tag), self.assertRaises(WRITER.Refused):
                    WRITER.check_body(body_with(lambda v: v['EmailTags'][tag].__setitem__(
                        'Value', v['EmailTags'][tag]['Value'] + char)), OWNER, FROM, APP_URL,
                        CONFIGURATION_SET, bad)
        # A lone surrogate arrives as a JSON escape (JSON.stringify never emits raw surrogates).
        for escape in (b'\\ud800', b'\\udfff', b'\\ud83d'):
            body = body_with(lambda v: v['Content']['Simple']['Subject'].__setitem__(
                'Data', v['Content']['Simple']['Subject']['Data'] + 'ZZSURR')).replace(b'ZZSURR', escape)
            with self.subTest(surrogate=escape), self.assertRaises(WRITER.Refused) as caught:
                WRITER.check_body(body, OWNER, FROM, *POLICY)
            self.assertEqual(caught.exception.reason, 'recipient')
        # A paired surrogate escape (an emoji) is an ordinary character.
        WRITER.check_body(body_with(lambda v: v['Content']['Simple']['Subject'].__setitem__(
            'Data', v['Content']['Simple']['Subject']['Data'] + 'ZZSURR')).replace(b'ZZSURR', b'\\ud83d\\ude00'),
            OWNER, FROM, *POLICY)
        # Multi-line Html is legitimate.
        WRITER.check_body(body_with(lambda v: v['Content']['Simple']['Body']['Html'].__setitem__(
            'Data', '<p>a</p>\r\n<p>b\u2028</p>\x00')), OWNER, FROM, *POLICY)

    def test_unsubscribe_headers_are_exactly_the_one_click_url_of_the_configured_app(self):
        unsubscribe = lambda text: body_with(lambda v: v['Content']['Simple']['Headers'][0].__setitem__('Value', text))
        post = lambda text: body_with(lambda v: v['Content']['Simple']['Headers'][1].__setitem__('Value', text))
        good = '<' + APP_URL + '/u/' + TOKEN + '/one-click>'
        bodies = {
            'mailto': unsubscribe('<mailto:unsubscribe@example.invalid>'),
            'other-origin': unsubscribe(good.replace('posta.example.invalid', 'evil.example.invalid')),
            'subdomain-prefix': unsubscribe(good.replace('https://', 'https://x.')),
            'http': unsubscribe(good.replace('https', 'http')),
            'extra-path': unsubscribe('<' + APP_URL + '/x/u/' + TOKEN + '/one-click>'),
            'trailing-path': unsubscribe('<' + APP_URL + '/u/' + TOKEN + '/one-click/x>'),
            'missing-one-click': unsubscribe('<' + APP_URL + '/u/' + TOKEN + '>'),
            'query': unsubscribe('<' + APP_URL + '/u/' + TOKEN + '/one-click?x=1>'),
            'no-brackets': unsubscribe(good[1:-1]),
            'two-urls': unsubscribe(good + ', <mailto:unsubscribe@example.invalid>'),
            'short-token': unsubscribe('<' + APP_URL + '/u/abc/one-click>'),
            'upper-token': unsubscribe('<' + APP_URL + '/u/' + TOKEN.upper() + '/one-click>'),
            'long-token': unsubscribe('<' + APP_URL + '/u/' + TOKEN + 'a/one-click>'),
            'slash-token': unsubscribe('<' + APP_URL + '/u/' + TOKEN[:32] + '/' + TOKEN[33:] + '/one-click>'),
            'post-other': post('List-Unsubscribe=One-click'),
            'post-spaced': post('List-Unsubscribe=One-Click '),
            'post-empty': post(''),
        }
        for name, body in bodies.items():
            with self.subTest(name=name), self.assertRaises(WRITER.Refused) as caught:
                WRITER.check_body(body, OWNER, FROM, *POLICY)
            self.assertEqual(caught.exception.reason, 'recipient')
        # The configured origin is what counts: a body for another app refuses.
        with self.assertRaises(WRITER.Refused):
            WRITER.check_body(NODE_BODY, OWNER, FROM, 'https://other.example.invalid', CONFIGURATION_SET, POLICY[2])

    def test_anything_but_the_owner_as_single_recipient_refuses(self):
        for name, body in REFUSED_BODIES.items():
            with self.subTest(name=name), self.assertRaises(WRITER.Refused) as caught:
                WRITER.parse_production_handoff(frame(signed_request(body)), NAME, OWNER, FROM, *POLICY[:2])
            self.assertEqual(caught.exception.reason, 'recipient')

    @unittest.skipUnless(LINUX, 'Linux SEQPACKET handoff and process locks')
    def test_deliver_refuses_before_any_tls_state_socket_or_lock(self):
        lab = {'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1'}
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(os.environ, lab, clear=True):
            path = Path(directory, 'sender.lock')
            path.touch()
            fd = os.open(path, os.O_RDONLY)
            self.addCleanup(os.close, fd)
            gate = WRITER.ArbitrationGate(fd, str(path))
            veto = object.__new__(WRITER.HmacChallengeVeto)

            class Reached(Exception):
                pass

            for name, body in {**REFUSED_BODIES, 'genuine': NODE_BODY}.items():
                with self.subTest(name=name):
                    handoff, peer = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
                    control, coordinator = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
                    with handoff, peer, control, coordinator, \
                            mock.patch.object(WRITER, 'MemoryTLS', side_effect=Reached) as tls, \
                            mock.patch.object(gate, 'acquire_read') as lock, \
                            mock.patch.object(WRITER, '_single_threaded', return_value=True):
                        # The suite may hold threads from other tests; the check is covered below.
                        peer.send(frame(signed_request(body)))
                        peer.close()
                        kwargs = dict(veto=veto, gate=gate, control=control, handoff=handoff,
                                      endpoint=('127.0.0.1', 4443), pinned=frozenset({'127.0.0.1'}),
                                      server_name=NAME, ca_data='', budget=1.0, response_budget=1.0,
                                      descriptors=(), owner=OWNER, from_address=FROM,
                                      app_url=APP_URL, configuration_set=CONFIGURATION_SET)
                        if name == 'genuine':
                            # Past the policy, the next step is the TLS state, then the socket.
                            with self.assertRaises(Reached):
                                WRITER.deliver(**kwargs)
                        else:
                            with self.assertRaises(WRITER.Refused) as caught:
                                WRITER.deliver(**kwargs)
                            self.assertEqual(caught.exception.reason, 'recipient')
                            tls.assert_not_called()
                        lock.assert_not_called()
                        with self.assertRaises(BlockingIOError):  # No challenge reached the coordinator.
                            coordinator.recv(1, socket.MSG_DONTWAIT)


class SingleThreadTest(unittest.TestCase):
    def test_deliver_is_unavailable_when_the_process_has_other_threads(self):
        with mock.patch.object(WRITER, '_single_threaded', return_value=False), \
                mock.patch.object(WRITER, 'in_fixture', return_value=True), \
                mock.patch.object(WRITER, 'MemoryTLS') as tls:
            gate = object.__new__(WRITER.ArbitrationGate)
            veto = object.__new__(WRITER.HmacChallengeVeto)
            with self.assertRaises(WRITER.Unavailable):
                WRITER.deliver(veto=veto, gate=gate, control=None, handoff=None,
                               endpoint=('127.0.0.1', 4443), pinned=frozenset({'127.0.0.1'}),
                               server_name=NAME, ca_data='', budget=1.0, response_budget=1.0,
                               descriptors=(), owner=OWNER, from_address=FROM,
                               app_url=APP_URL, configuration_set=CONFIGURATION_SET)
            tls.assert_not_called()

    def test_single_threaded_counts_the_tasks_of_this_process(self):
        with mock.patch.object(WRITER.os, 'listdir', return_value=['1']) as listing:
            self.assertTrue(WRITER._single_threaded())
        listing.assert_called_once_with('/proc/self/task')
        with mock.patch.object(WRITER.os, 'listdir', return_value=['1', '2']):
            self.assertFalse(WRITER._single_threaded())

class ConfigTest(unittest.TestCase):
    def test_production_config(self):
        value = WRITER.parse_config(config(), 'production', own_ids=(991, 991))
        self.assertEqual((value['endpoint'], value['port']), ('52.94.0.10', 443))
        self.assertEqual(value['pinned'], frozenset({'52.94.0.10', '52.94.0.11'}))

    def test_refuses_non_pinned_or_non_literal_endpoints_and_lab_settings_in_production(self):
        bad = {
            'unpinned': config(endpoint='52.94.0.12'),
            'hostname': config(endpoint=NAME, pinnedAddresses=[NAME]),
            'ipv6': config(endpoint='2600:1f18::1', pinnedAddresses=['2600:1f18::1']),
            'loopback': config(endpoint='127.0.0.1', pinnedAddresses=['127.0.0.1']),
            'private': config(endpoint='10.0.0.1', pinnedAddresses=['10.0.0.1']),
            'noncanonical': config(endpoint='052.94.0.10', pinnedAddresses=['052.94.0.10']),
            'duplicate-pin': config(pinnedAddresses=['52.94.0.10', '52.94.0.10']),
            'empty-pins': config(pinnedAddresses=[]),
            'port': config(port=8443),
            'server-name': config(serverName='email.example.com'),
            'arbitration': config(arbitrationPath='/tmp/sender.lock'),
            'sender-is-writer': config(sender={'uid': 991, 'gid': 990}),
            'sender-root': config(sender={'uid': 0, 'gid': 0}),
            'budget': config(budgetMs=60000),
            'response-budget': config(responseBudgetMs=0),
            'extra-key': config(extra=1),
            'protocol': config(protocol='POSTA_OWNER_SES_WRITER_CONFIG_V0'),
            'bool-port': config(port=True),
            'no-owner': json.dumps({k: v for k, v in json.loads(config()).items() if k != 'ownerAddress'}).encode(),
            'no-from': json.dumps({k: v for k, v in json.loads(config()).items() if k != 'fromAddress'}).encode(),
            'owner-display-name': config(ownerAddress='Owner <owner@example.invalid>'),
            'owner-list': config(ownerAddress=[OWNER]),
            'owner-two-at': config(ownerAddress='a@b@example.invalid'),
            'owner-empty': config(ownerAddress=''),
            'from-crlf': config(fromAddress='sender@example.invalid\r\nBcc: x@example.invalid'),
            'no-app-url': json.dumps({k: v for k, v in json.loads(config()).items() if k != 'appUrl'}).encode(),
            'app-http': config(appUrl='http://posta.example.invalid'),
            'app-path': config(appUrl='https://posta.example.invalid/app'),
            'app-trailing-slash': config(appUrl='https://posta.example.invalid/'),
            'app-query': config(appUrl='https://posta.example.invalid?x=1'),
            'app-fragment': config(appUrl='https://posta.example.invalid#x'),
            'app-port': config(appUrl='https://posta.example.invalid:8443'),
            'app-userinfo': config(appUrl='https://user@posta.example.invalid'),
            'app-uppercase': config(appUrl='https://Posta.example.invalid'),
            'app-single-label': config(appUrl='https://localhost'),
            'app-ip': config(appUrl='https://203.0.113.7'),
            'app-newline': config(appUrl='https://posta.example.invalid\n'),
            'app-empty': config(appUrl=''),
            'app-list': config(appUrl=['https://posta.example.invalid']),
            'set-empty': config(configurationSetName=''),
            'set-bad-char': config(configurationSetName='a b'),
            'set-newline': config(configurationSetName='owner-test\n'),
            'set-null': config(configurationSetName=None),
            'set-long': config(configurationSetName='a' * 65),
        }
        for name, raw in bad.items():
            with self.subTest(name=name), self.assertRaises(WRITER.Refused):
                WRITER.parse_config(raw, 'production', own_ids=(991, 991))

    def test_app_url_and_optional_configuration_set_are_parsed(self):
        value = WRITER.parse_config(config(), 'production', own_ids=(991, 991))
        self.assertEqual((value['appUrl'], value['configurationSet']), (APP_URL, CONFIGURATION_SET))
        bare = json.dumps({k: v for k, v in json.loads(config()).items() if k != 'configurationSetName'}).encode()
        # Production always carries the configuration set the Node sender sets; the lab may omit it.
        with self.assertRaises(WRITER.Refused):
            WRITER.parse_config(bare, 'production', own_ids=(991, 991))
        lab = json.dumps({**{k: v for k, v in json.loads(bare).items()}, 'endpoint': '127.0.0.1',
                          'pinnedAddresses': ['127.0.0.1'], 'port': 4443,
                          'arbitrationPath': '/tmp/x/sender.lock', 'budgetMs': 200}).encode()
        value = WRITER.parse_config(lab, 'test', own_ids=(1000, 1000))
        self.assertIsNone(value['configurationSet'])

    def test_lab_config_allows_loopback_and_any_absolute_arbitration_path(self):
        value = WRITER.parse_config(config(endpoint='127.0.0.1', pinnedAddresses=['127.0.0.1'], port=4443,
                                           arbitrationPath='/tmp/x/sender.lock', budgetMs=200), 'test',
                                    own_ids=(1000, 1000))
        self.assertEqual(value['endpoint'], '127.0.0.1')
        self.assertEqual((value['owner'], value['from']), (OWNER, FROM))
        with self.assertRaises(WRITER.Refused):
            WRITER.parse_config(config(endpoint='127.0.0.2', pinnedAddresses=['127.0.0.1'], port=4443,
                                       arbitrationPath='/tmp/x/sender.lock'), 'test', own_ids=(1000, 1000))

    def test_lab_config_refuses_global_and_private_addresses(self):
        # A lab run must never reach the real service: loopback only, any port.
        for name, pins in (('ses-global-443', ['52.94.0.10']), ('global-and-loopback', ['127.0.0.1', '52.94.0.10']),
                           ('private', ['10.0.0.1']), ('unspecified', ['0.0.0.0']),
                           ('link-local', ['169.254.169.254'])):
            for port in (443, 4443):
                with self.subTest(name=name, port=port), self.assertRaises(WRITER.Refused):
                    WRITER.parse_config(config(endpoint=pins[-1], pinnedAddresses=pins, port=port,
                                               arbitrationPath='/tmp/x/sender.lock'), 'test', own_ids=(1000, 1000))
        self.assertFalse(WRITER._pinnable('52.94.0.10', 'test'))
        self.assertTrue(WRITER._pinnable('52.94.0.10', 'production'))
        self.assertFalse(WRITER._pinnable('127.0.0.1', 'production'))
        self.assertFalse(WRITER._pinnable('127.0.0.1', 'other'))


class EnvironmentTest(unittest.TestCase):
    base = {'POSTA_INTAKE_ROLE': 'owner-ses-writer', 'NODE_ENV': 'production',
            'CREDENTIALS_DIRECTORY': '/run/credentials/posta-owner-ses-writer.service'}

    def test_modes(self):
        self.assertEqual(WRITER.writer_mode(self.base, platform='linux'), 'production')
        lab = {**self.base, 'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1'}
        self.assertEqual(WRITER.writer_mode(lab, platform='linux'), 'test')
        for environ in ({**self.base, 'POSTA_INTAKE_ROLE': 'owner-ses'}, {**self.base, 'NODE_ENV': 'development'},
                        {**self.base, 'POSTA_TEST_SLICE': '1'}, {**lab, 'AWS_LAMBDA_FUNCTION_NAME': 'x'}):
            with self.subTest(environ=environ), self.assertRaises(WRITER.Refused):
                WRITER.writer_mode(environ, platform='linux')
        with self.assertRaises(WRITER.Refused):
            WRITER.writer_mode(lab, platform='darwin')

    def test_environment_is_an_allow_list_with_no_credentials_or_tls_overrides(self):
        WRITER.check_environment({**self.base, 'PATH': '/usr/bin:/bin', 'INVOCATION_ID': 'a' * 32}, 'production')
        for name in ('AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE',
                     'SSLKEYLOGFILE', 'OPENSSL_CONF', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'PYTHONPATH',
                     'LD_PRELOAD', 'HTTPS_PROXY', 'POSTA_TEST_SLICE'):
            with self.subTest(name=name), self.assertRaises(WRITER.Refused):
                WRITER.check_environment({**self.base, name: 'x'}, 'production')
        for bad in ({**self.base, 'CREDENTIALS_DIRECTORY': 'relative'},
                    {k: v for k, v in self.base.items() if k != 'CREDENTIALS_DIRECTORY'},
                    {**self.base, 'PATH': 'a\nb'}):
            with self.subTest(bad=bad), self.assertRaises(WRITER.Refused):
                WRITER.check_environment(bad, 'production')


class CredentialsTest(unittest.TestCase):
    def test_directory_holds_exactly_config_and_ca_and_never_ses_credentials(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, WRITER.CONFIG_NAME).write_bytes(config())
            Path(directory, WRITER.CA_NAME).write_text('-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n')
            raw, ca = WRITER.read_credentials(directory)
            self.assertEqual(raw, config())
            self.assertIn('BEGIN CERTIFICATE', ca)
            Path(directory, 'posta-owner-ses-credentials').write_text('{}')
            with self.assertRaises(WRITER.Refused):
                WRITER.read_credentials(directory)

    def test_attempt_material(self):
        key, head = os.urandom(32), '7' * 64
        good = json.dumps({'protocol': WRITER.ATTEMPT_PROTOCOL, 'key': key.hex(), 'head': head},
                          separators=(',', ':')).encode()
        self.assertEqual(WRITER.parse_attempt(good), (key, head))
        for raw in (b'', good + b'x', good.replace(b'"head"', b'"head2"'),
                    json.dumps({'protocol': WRITER.ATTEMPT_PROTOCOL, 'key': '00', 'head': head}).encode()):
            with self.subTest(raw=raw), self.assertRaises(WRITER.Refused):
                WRITER.parse_attempt(raw)


class ResponseTest(unittest.TestCase):
    def test_complete_200_with_message_id_is_accepted(self):
        status, body = WRITER.parse_http_response(response(), eof=False)
        self.assertEqual(status, 200)
        self.assertEqual(WRITER.classify_response(status, body),
                         {'outcome': 'accepted', 'messageId': '0100018c-aaaa-bbbb-cccc-000000000000-000000',
                          'status': 200, 'reason': None})

    def test_incomplete_responses_wait_for_more_bytes(self):
        raw = response()
        for cut in (0, 10, raw.index(b'\r\n\r\n') + 2, len(raw) - 1):
            with self.subTest(cut=cut):
                self.assertIsNone(WRITER.parse_http_response(raw[:cut], eof=False))
                with self.assertRaises(WRITER.Unavailable):
                    WRITER.parse_http_response(raw[:cut], eof=True)

    def test_non_200_or_unparsed_bodies_are_uncertain_never_accepted(self):
        for status, body, reason in ((400, b'{"message":"MessageRejected"}', 'status'),
                                     (500, b'{}', 'status'), (200, b'{"MessageId":""}', 'unparsed'),
                                     (200, b'{"MessageId":"a b"}', 'unparsed'), (200, b'[]', 'unparsed'),
                                     (200, b'{"MessageId":"x","MessageId":"y"}', 'unparsed'),
                                     (200, b'{"MessageId":"x","Extra":1}', 'unparsed'), (200, b'\xff', 'unparsed')):
            with self.subTest(status=status, body=body):
                self.assertEqual(WRITER.classify_response(status, body),
                                 {'outcome': 'uncertain', 'messageId': None, 'status': status, 'reason': reason})

    def test_malformed_framing_is_refused(self):
        body = b'{"MessageId":"x"}'
        for raw in (response(headers=[b'transfer-encoding: chunked']) ,
                    response(headers=[b'content-length: 5', b'content-length: 5'], body=b'12345'),
                    response(headers=[b'content-length: x']),
                    response(headers=[b'content-length: %d' % (len(body) - 1)], body=body),
                    response(headers=[b'content-length: %d' % len(body), b'x-evil: a\nb'], body=body),
                    b'HTTP/2 200\r\ncontent-length: 0\r\n\r\n',
                    b'HTTP/1.1 200 OK\r\ncontent-length: 99999999\r\n\r\n'):
            with self.subTest(raw=raw[:60]), self.assertRaises(WRITER.Unavailable):
                WRITER.parse_http_response(raw, eof=False)


class ResultProtocolTest(unittest.TestCase):
    def test_result_frame_is_signed_canonical_json_bound_to_the_challenge(self):
        key = b'\x2a' * 32
        challenge = {'protocol': WRITER.PROTOCOL, 'installationId': 'i', 'generationId': 'g', 'epochId': 'e',
                     'attemptId': 'a', 'jobId': 'j', 'pid': 1234, 'nonce': 'n' * 64,
                     'requestSha256': '1' * 64, 'recordSha256': '2' * 64, 'head': '7' * 64}
        outcome = {'outcome': 'accepted', 'messageId': 'm-1', 'status': 200, 'reason': None}
        wire = WRITER.result_frame(key, challenge, outcome)
        value = json.loads(wire)
        mac = value.pop('mac')
        self.assertEqual(list(value), ['protocol', *WRITER.IDENTITY, 'pid', 'nonce', 'requestSha256',
                                       'recordSha256', 'outcome', 'messageId', 'status', 'reason'])
        self.assertEqual(value['protocol'], WRITER.RESULT_PROTOCOL)
        self.assertEqual(mac, WRITER.sign(key, value))
        with self.assertRaises(WRITER.Unavailable):
            WRITER.result_frame(key, challenge, {**outcome, 'outcome': 'resend'})


class VetoOwnerTest(unittest.TestCase):
    def test_production_has_no_veto_owner_until_s4(self):
        left, right = socket.socketpair()
        with left, right:
            with self.assertRaises(WRITER.Refused) as caught:
                WRITER.resolve_veto_owner('production', left, b'\0' * 32, '7' * 64)
            self.assertEqual(caught.exception.reason, 'veto-owner-absent')

    def test_the_test_double_veto_exists_only_inside_the_lab_boundary(self):
        left, right = socket.socketpair()
        with left, right, mock.patch.dict(os.environ, {'NODE_ENV': 'production'}, clear=True):
            with self.assertRaises(WRITER.Refused):
                WRITER.resolve_veto_owner('test', left, b'\0' * 32, '7' * 64)
            with self.assertRaises(WRITER.Unavailable):
                WRITER.HmacChallengeVeto(left, b'\0' * 32, '7' * 64)

    def test_deliver_refuses_anything_but_the_lab_veto(self):
        with self.assertRaises(WRITER.Unavailable):
            WRITER.deliver(veto=object(), gate=None, control=None, handoff=None,
                           endpoint=('127.0.0.1', 1), pinned=frozenset({'127.0.0.1'}), server_name=NAME,
                           ca_data='', budget=1.0, response_budget=1.0, descriptors=(), owner=OWNER,
                           from_address=FROM, app_url=APP_URL, configuration_set=CONFIGURATION_SET)

    def test_lab_deliver_never_opens_a_socket_to_a_non_loopback_address(self):
        veto = object.__new__(WRITER.HmacChallengeVeto)
        lab = {'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1'}
        for host, port in (('52.94.0.10', 443), ('10.0.0.1', 443), ('0.0.0.0', 443), ('169.254.169.254', 80)):
            with self.subTest(host=host), mock.patch.dict(os.environ, lab, clear=True), \
                    mock.patch.object(WRITER, 'in_fixture', return_value=True), \
                    mock.patch.object(WRITER, 'MemoryTLS') as tls, \
                    mock.patch.object(WRITER.socket, 'socket') as opened, self.assertRaises(WRITER.Unavailable):
                WRITER.deliver(veto=veto, gate=None, control=None, handoff=None, endpoint=(host, port),
                               pinned=frozenset({host}), server_name=NAME, ca_data='', budget=1.0,
                               response_budget=1.0, descriptors=(), owner=OWNER, from_address=FROM,
                               app_url=APP_URL, configuration_set=CONFIGURATION_SET)
            tls.assert_not_called()
            opened.assert_not_called()


class EntryTest(unittest.TestCase):
    def run_entry(self, environ, *args, timeout=20):
        return subprocess.run([sys.executable, '-I', '-B', str(SCRIPT), *args], capture_output=True, text=True,
                              env=environ, timeout=timeout)

    def test_entry_fails_closed_without_the_descriptor_contract(self):
        environ = {'POSTA_INTAKE_ROLE': 'owner-ses-writer', 'NODE_ENV': 'production',
                   'CREDENTIALS_DIRECTORY': '/nonexistent'}
        run = self.run_entry(environ)
        self.assertEqual(run.returncode, 1)
        self.assertEqual(run.stdout, '')
        reason = 'descriptors' if LINUX else 'platform'
        self.assertEqual(run.stderr, '{"ownerSesTlsWriter":"refused","reason":"%s"}\n' % reason)

    def test_entry_refuses_arguments_and_foreign_roles(self):
        for environ, args, reason in (
                ({'POSTA_INTAKE_ROLE': 'owner-ses-writer', 'NODE_ENV': 'production'}, ('--endpoint', '1.2.3.4'), 'argv'),
                ({'POSTA_INTAKE_ROLE': 'owner-ses', 'NODE_ENV': 'production'}, (), 'role'),
                ({'POSTA_INTAKE_ROLE': 'owner-ses-writer', 'NODE_ENV': 'production', 'AWS_ACCESS_KEY_ID': 'x',
                  'CREDENTIALS_DIRECTORY': '/x'}, (), 'environment')):
            with self.subTest(reason=reason):
                run = self.run_entry(environ, *args)
                self.assertEqual(run.returncode, 1)
                expected = reason if LINUX else 'platform'
                self.assertEqual(run.stderr, '{"ownerSesTlsWriter":"refused","reason":"%s"}\n' % expected)

    def test_openssl_environment_refuses_before_openssl_initialises(self):
        # Before S3-fix the module imported ssl/hashlib first, so OpenSSL opened
        # OPENSSL_CONF (a FIFO here) and blocked before the allow list ran.
        with tempfile.TemporaryDirectory() as directory:
            fifo = os.path.join(directory, 'openssl.fifo')
            os.mkfifo(fifo)
            for name in ('OPENSSL_CONF', 'OPENSSL_MODULES', 'OPENSSL_ENGINES', 'OPENSSL_ia32cap', 'SSL_CERT_FILE',
                         'SSLKEYLOGFILE'):
                environ = {'POSTA_INTAKE_ROLE': 'owner-ses-writer', 'NODE_ENV': 'production',
                           'CREDENTIALS_DIRECTORY': '/nonexistent', name: fifo}
                with self.subTest(name=name):
                    run = self.run_entry(environ, timeout=10)
                    self.assertEqual(run.returncode, 1)
                    expected = 'environment' if LINUX else 'platform'
                    self.assertEqual(run.stderr, '{"ownerSesTlsWriter":"refused","reason":"%s"}\n' % expected)
                    with self.assertRaises(OSError):  # No reader ever opened the FIFO.
                        os.close(os.open(fifo, os.O_WRONLY | os.O_NONBLOCK))

    def test_a_refused_entry_imports_only_os_and_sys(self):
        run = subprocess.run([sys.executable, '-I', '-B', '-X', 'importtime', str(SCRIPT)], capture_output=True,
                             text=True, env={'POSTA_INTAKE_ROLE': 'owner-ses-writer', 'NODE_ENV': 'production',
                                             'CREDENTIALS_DIRECTORY': '/x', 'OPENSSL_CONF': '/dev/null'},
                             timeout=20)
        self.assertEqual(run.returncode, 1)
        imported = {line.rsplit('|', 1)[1].strip() for line in run.stderr.splitlines()
                    if line.startswith('import time:') and '|' in line}
        self.assertTrue(imported, run.stderr[-500:])  # The probe works.
        heavy = {'ssl', '_ssl', 'hashlib', '_hashlib', 'hmac', 'socket', '_socket', 'json', 're', 'ipaddress',
                 'select', 'fcntl'}
        self.assertEqual(imported & heavy, set())

    def test_a_broken_stderr_does_not_change_the_exit_status(self):
        # Before S3-fix a broken stderr pipe turned the refusal into exit 120.
        read, write = os.pipe()
        os.close(read)
        try:
            run = subprocess.run([sys.executable, '-I', '-B', str(SCRIPT)], stdout=subprocess.DEVNULL, stderr=write,
                                 env={'POSTA_INTAKE_ROLE': 'owner-ses-writer', 'NODE_ENV': 'production',
                                      'CREDENTIALS_DIRECTORY': '/nonexistent'}, timeout=20)
        finally:
            os.close(write)
        self.assertEqual(run.returncode, 1)

    def test_main_returns_the_computed_status_whatever_happens_to_stderr(self):
        accepted = {'outcome': 'accepted', 'messageId': 'm', 'status': 200, 'reason': None}
        uncertain = {'outcome': 'uncertain', 'messageId': None, 'status': None, 'reason': 'transport'}
        config_value = {'arbitrationPath': '/x', 'sender': (1, 1), 'endpoint': '127.0.0.1', 'port': 1,
                        'pinned': frozenset(), 'serverName': NAME, 'budget': 1.0, 'responseBudget': 1.0,
                        'owner': OWNER, 'from': FROM, 'appUrl': APP_URL, 'configurationSet': None}

        class Late:  # A send happened, then delivery itself failed.
            started = True

        for outcome, code in ((accepted, 0), (uncertain, 2), (RuntimeError('after send'), 2)):
            for failure in (BrokenPipeError(), OSError(9, 'EBADF'), ValueError('closed'), KeyboardInterrupt()):
                with self.subTest(outcome=outcome, failure=type(failure).__name__), \
                        mock.patch.object(WRITER, 'preflight', return_value='test'), \
                        mock.patch.object(WRITER, 'open_descriptors', return_value=WRITER.INHERITED), \
                        mock.patch.object(WRITER, 'read_credentials', return_value=(b'', '')), \
                        mock.patch.object(WRITER, 'parse_config', return_value=config_value), \
                        mock.patch.object(WRITER, '_adopt'), mock.patch.object(WRITER, 'ArbitrationGate'), \
                        mock.patch.object(WRITER, 'read_attempt', return_value=(b'\0' * 32, '7' * 64)), \
                        mock.patch.object(WRITER.os, 'close'), mock.patch.object(WRITER, 'handoff_peer'), \
                        mock.patch.object(WRITER, 'resolve_veto_owner', return_value=Late()), \
                        mock.patch.object(WRITER, 'deliver', side_effect=[outcome]), \
                        mock.patch.object(WRITER.os, 'write', side_effect=failure) as write, \
                        mock.patch.object(sys, 'stderr', None):
                    self.assertEqual(WRITER.main(argv=['writer'], environ={'CREDENTIALS_DIRECTORY': '/x'}), code)
                    write.assert_called_once()

    @unittest.skipUnless(LINUX, 'procfs descriptor scan')
    def test_descriptor_scan_ignores_its_own_listing_descriptor(self):
        fds = WRITER.open_descriptors()
        self.assertEqual(list(fds), sorted(fds))
        self.assertTrue({0, 1, 2} <= set(fds))
        probe = os.open(os.devnull, os.O_RDONLY)
        try:
            self.assertIn(probe, WRITER.open_descriptors())
        finally:
            os.close(probe)
        self.assertNotIn(probe, WRITER.open_descriptors())


@unittest.skipUnless(LINUX and shutil.which('node') and shutil.which('openssl'), 'Linux harness with node')
class LinuxHarnessTest(unittest.TestCase):
    """Runs the S3 end-to-end harness. In the lab it runs inside Docker (see module docstring)."""

    def scenario(self, name):
        with tempfile.TemporaryDirectory() as directory:
            run = subprocess.run([sys.executable, '-I', '-B', str(HARNESS), 'run', name, shutil.which('node')],
                                 cwd=directory, capture_output=True, text=True, timeout=90,
                                 env={'PATH': '/usr/bin:/bin:/usr/local/bin'})
            self.assertEqual(run.returncode, 0, run.stderr[-3000:])
            return json.loads(run.stdout)

    def test_the_network_audit_wrapper_kills_inet_sockets_and_lookups(self):
        run = subprocess.run([sys.executable, '-I', '-B', str(HARNESS), 'audit-selftest'], capture_output=True,
                             text=True, timeout=60, check=True)
        self.assertEqual(json.loads(run.stdout), {'inet': 77, 'lookup': 77, 'unix': 0})

    def test_all_scenarios(self):
        for name, expected in json.loads(subprocess.run(
                [sys.executable, '-I', '-B', str(HARNESS), 'expected'], capture_output=True, text=True,
                check=True).stdout).items():
            with self.subTest(name=name):
                if name == 'production' and os.geteuid() != 0:
                    self.skipTest('production scenario needs root for /run/posta-owner-ses-arbitration')
                self.assertEqual(self.scenario(name), {'scenario': name, **expected})


if __name__ == '__main__':
    unittest.main()
