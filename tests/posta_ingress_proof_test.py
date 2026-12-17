"""POSTA_INGRESS_PROOF_V1 codec, refusal rules and bootstrap ordering.

Pure unit tests: no network, no systemd, no root. The witness signature is
represented by a well-formed placeholder because the pinned peer, not the
supervisor, verifies Ed25519 (exercised in the Linux systemd fixture).
"""
import base64
import contextlib
import copy
import hashlib
import hmac
import importlib.util
import io
import json
from pathlib import Path
import struct
import time
import types
import unittest
import uuid
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


P = load('posta_ingress_proof_under_test', 'scripts/posta_ingress_proof.py')
B = load('posta_ingress_bootstrap_under_test', 'scripts/posta-supervisor-bootstrap.py')
H = load('posta_ingress_preauthorization_under_test', 'scripts/posta_main_checkpoint_preauthorization.py')
E = load('posta_ingress_entry_under_test', 'scripts/posta-supervisor-operational-v2.py')

TIP = '1' * 64
BOOT = '11111111-1111-4111-8111-111111111111'
INVOCATION = 'a' * 32
SIGNATURE = base64.urlsafe_b64encode(b'\x07' * 64).decode('ascii').rstrip('=')
WITNESS = {'publicKeyEd25519': base64.urlsafe_b64encode(b'\x01' * 32).decode('ascii').rstrip('=')}
PREVIOUS_LOCAL = '22222222-2222-4222-8222-222222222222'


def seal(**changes):
    value = {
        'protocol': P.PROTOCOL, 'kind': 'seal', 'installationId': 'installation', 'generationId': 'gen-1',
        'epochId': 'epoch-1', 'localGeneration': PREVIOUS_LOCAL, 'bootId': BOOT,
        'supervisorInvocationId': 'b' * 32, 'releaseSha256': 'c' * 64, 'coordinatorInvocationId': 'd' * 32,
        'ledgerTipSha256': TIP, 'mainDev': '1', 'mainIno': '2', 'spoolDev': None, 'spoolIno': None,
        'noticeTerminal': {'position': '3', 'digest': 'e' * 64},
        'captureTerminal': {'position': '3', 'digest': 'f' * 64},
        'coverage': 'complete', 'pending': False, 'receiverSocket': 'inactive', 'previousRecordSha256': None}
    value.update(changes)
    return value


def request(nonce=None):
    return P.observe_request(installation_id='installation', predecessor_sha256=TIP, boot_id=BOOT,
                             supervisor_invocation_id=INVOCATION, nonce=nonce)


def observation(req, *, state='sealed', record=None, signature=SIGNATURE, **changes):
    record = seal() if record is None and state != 'genesis' else record
    payload = {'protocol': P.PROTOCOL, 'op': 'observation', 'requestSha256': P.request_sha256(req),
               'nonce': req['nonce'], 'installationId': req['installationId'], 'witnessRevision': '4',
               'state': state, 'record': record,
               'recordSha256': None if record is None else hashlib.sha256(
                   b'posta/ingress-proof/record/v1\n' + P.canonical(record)).hexdigest()}
    payload.update(changes)
    return {'payload': payload, 'signature': signature}


EXPECTED = {'installationId': 'installation', 'predecessorSha256': TIP, 'mainDev': '1', 'mainIno': '2',
            'spoolDev': None, 'spoolIno': None}


class CodecTest(unittest.TestCase):
    def test_canonical_vector_domain_digest_and_frame(self):
        value = {'b': '1', 'a': [True, None]}
        raw = b'{"a":[true,null],"b":"1"}\n'
        self.assertEqual(P.canonical(value), raw)
        self.assertEqual(P.parse(raw), value)
        self.assertEqual(P.digest('record', value),
                         hashlib.sha256(b'posta/ingress-proof/record/v1\n' + raw).hexdigest())
        self.assertNotEqual(P.digest('record', value), P.digest('notice', value))
        self.assertEqual(P.frame(['a', 'bc']), b'\x00\x00\x00\x01a\x00\x00\x00\x02bc')
        self.assertEqual(P.genesis_digest('installation', PREVIOUS_LOCAL), hashlib.sha256(
            b'posta/ingress-proof/genesis/v1\n{"installationId":"installation","localGeneration":"' +
            PREVIOUS_LOCAL.encode() + b'"}\n').hexdigest())
        for kind in ('unknown', 'record/v1', ''):
            with self.assertRaises(P.ProofRefused):
                P.domain(kind)

    def test_chain_macs_bind_domain_fields_and_separate_keys(self):
        key, other = b'k' * 32, b'q' * 32
        genesis = P.genesis_digest('installation', PREVIOUS_LOCAL)
        expected = hmac.new(key, b''.join(struct.pack('!I', len(f)) + f for f in (
            b'posta/ingress-proof/notice/v1', b'installation', PREVIOUS_LOCAL.encode(), b'1', b'notice-1',
            b'unsubscribe', genesis.encode())), hashlib.sha256).hexdigest()
        notice = P.notice_mac(key, 'installation', PREVIOUS_LOCAL, '1', 'notice-1', 'unsubscribe', genesis)
        self.assertEqual(notice, expected)
        self.assertNotEqual(notice, P.notice_mac(other, 'installation', PREVIOUS_LOCAL, '1', 'notice-1', 'unsubscribe', genesis))
        capture = P.capture_mac(other, 'installation', PREVIOUS_LOCAL, '1', notice, 'unsubscribe', 'c' * 64, genesis)
        self.assertNotEqual(capture, notice)
        for bad in (b'short', 'k' * 32):
            with self.assertRaises(P.ProofRefused):
                P.notice_mac(bad, 'installation', PREVIOUS_LOCAL, '1', 'notice-1', 'unsubscribe', genesis)
        with self.assertRaises(P.ProofRefused):
            P.notice_mac(key, 'installation', PREVIOUS_LOCAL, '01', 'notice-1', 'unsubscribe', genesis)

    def test_parser_refuses_extra_crlf_missing_newline_order_duplicate_nan_and_size(self):
        raw = P.canonical(seal())
        P.validate_record(P.parse(raw))
        variants = (
            raw[:-1],
            raw[:-1] + b'\r\n',
            raw.replace(b'"captureTerminal"', b'"captureTerminal" ', 1),
            b'{"b":"1","a":"2"}\n',
            b'{"a":"1","a":"1"}\n',
            b'{"a":NaN}\n',
            b'{"a":1.5}\n',
            b'{"a":"' + b'x' * 4100 + b'"}\n',
            '{"a":"é"}\n'.encode('utf-8'),
            b'["a"]\n',
        )
        for variant in variants:
            with self.subTest(variant=variant[:40]):
                with self.assertRaises(P.ProofRefused):
                    P.parse(variant)
        with self.assertRaises(P.ProofRefused):
            P.validate_record(dict(seal(), extra=None))
        with self.assertRaises(P.ProofRefused):
            P.validate_record({k: v for k, v in seal().items() if k != 'pending'})

    def test_record_invariants_for_open_and_complete_seal(self):
        opened = P.open_record(installation_id='installation', generation_id='gen-2', epoch_id='epoch-2',
            local_generation=str(uuid.uuid4()), boot_id=BOOT, supervisor_invocation_id=INVOCATION,
            release_sha256='c' * 64, ledger_tip_sha256='9' * 64, main_dev='1', main_ino='2',
            previous_record_sha256=P.record_sha256(seal()))
        self.assertEqual((opened['coverage'], opened['pending'], opened['coordinatorInvocationId']), ('unknown', False, None))
        for change in ({'coverage': 'complete'}, {'pending': True}, {'coordinatorInvocationId': 'd' * 32},
                       {'noticeTerminal': {'position': '1', 'digest': 'e' * 64}}):
            with self.assertRaises(P.ProofRefused):
                P.validate_record({**opened, **change})
        for change in ({'pending': True}, {'receiverSocket': 'unknown'},
                       {'captureTerminal': {'position': '2', 'digest': 'f' * 64}},
                       {'mainDev': 1}, {'spoolDev': '3'}, {'bootId': 'AAAAAAAA-1111-4111-8111-111111111111'}, {'kind': 'close'}):
            with self.assertRaises(P.ProofRefused):
                P.validate_record(seal(**change))
        P.validate_record(seal(coverage='unknown', pending=True, receiverSocket='unknown'))


class ObservationTest(unittest.TestCase):
    def test_fresh_sealed_complete_observation_is_accepted(self):
        req = request()
        payload = P.validate_observation(observation(req), request=req, deadline=time.monotonic() + 5)
        self.assertEqual(P.require_sealed_predecessor(payload, expected=EXPECTED)['kind'], 'seal')

    def test_signature_format_domain_swap_nonce_replay_and_deadline_refuse(self):
        req = request()
        deadline = time.monotonic() + 5
        cases = {
            'signature': [observation(req, signature=SIGNATURE + '='), observation(req, signature=SIGNATURE[:-1]),
                          observation(req, signature='!' * 86)],
            'record-digest': [observation(req, recordSha256=hashlib.sha256(
                b'posta/ingress-proof/notice/v1\n' + P.canonical(seal())).hexdigest())],
            'observation-replay': [observation(request()), observation(req, nonce='0' * 64)],
        }
        for reason, values in cases.items():
            for value in values:
                with self.subTest(reason=reason):
                    with self.assertRaises(P.ProofRefused) as caught:
                        P.validate_observation(value, request=req, deadline=deadline)
                    self.assertEqual(caught.exception.reason, reason)
        with self.assertRaises(P.ProofRefused) as caught:
            P.validate_observation(observation(req), request=req, deadline=time.monotonic() - 0.001)
        self.assertEqual(caught.exception.reason, 'deadline')
        extra = observation(req)
        extra['payload']['extra'] = None
        with self.assertRaises(P.ProofRefused):
            P.validate_observation(extra, request=req, deadline=deadline)

    def test_admission_refuses_every_uncertain_predecessor(self):
        req = request()
        cases = (
            ('witness-open', dict(state='open', record=P.open_record(installation_id='installation', generation_id='gen-1',
                epoch_id='epoch-1', local_generation=PREVIOUS_LOCAL, boot_id=BOOT, supervisor_invocation_id='b' * 32,
                release_sha256='c' * 64, ledger_tip_sha256=TIP, main_dev='1', main_ino='2', previous_record_sha256=None))),
            ('witness-genesis', dict(state='genesis', record=None)),
            ('coverage-unknown', dict(record=seal(coverage='unknown'))),
            ('pending', dict(record=seal(coverage='unknown', pending=True))),
            ('receiver-socket', dict(record=seal(coverage='unknown', receiverSocket='unknown'))),
            ('terminal-divergent', dict(record=seal(coverage='unknown', captureTerminal={'position': '2', 'digest': 'f' * 64}))),
            ('ledger-tip-mismatch', dict(record=seal(ledgerTipSha256='2' * 64))),
            ('physical-identity', dict(record=seal(mainIno='3'))),
        )
        for reason, options in cases:
            with self.subTest(reason=reason):
                payload = P.validate_observation(observation(req, **options), request=req, deadline=time.monotonic() + 5)
                with self.assertRaises(P.ProofRefused) as caught:
                    P.require_sealed_predecessor(payload, expected=EXPECTED)
                self.assertEqual(caught.exception.reason, reason)

    def test_local_marker_absence_identity_chain_and_divergence(self):
        record = seal()
        self.assertTrue(P.check_local_marker(record, None))
        self.assertTrue(P.check_local_marker(record, P.canonical(record)))
        opened = P.open_record(installation_id='installation', generation_id='gen-1', epoch_id='epoch-1',
            local_generation=PREVIOUS_LOCAL, boot_id=BOOT, supervisor_invocation_id='b' * 32, release_sha256='c' * 64,
            ledger_tip_sha256='8' * 64, main_dev='1', main_ino='2', previous_record_sha256=None)
        chained = seal(previousRecordSha256=P.record_sha256(opened))
        self.assertTrue(P.check_local_marker(chained, P.canonical(opened)))
        for marker, reason in ((P.canonical(seal(noticeTerminal={'position': '4', 'digest': 'e' * 64},
                                                 captureTerminal={'position': '4', 'digest': 'f' * 64})), 'local-terminal-divergent'),
                               (P.canonical(seal(releaseSha256='9' * 64)), 'local-marker-divergent'),
                               (P.canonical(opened), 'local-marker-divergent')):
            with self.subTest(reason=reason):
                with self.assertRaises(P.ProofRefused) as caught:
                    P.check_local_marker(record, marker)
                self.assertEqual(caught.exception.reason, reason)

    def test_open_confirmation_must_echo_the_same_record_and_new_tip(self):
        claim = '9' * 64
        opened = P.open_record(installation_id='installation', generation_id='gen-2', epoch_id='epoch-2',
            local_generation=str(uuid.uuid4()), boot_id=BOOT, supervisor_invocation_id=INVOCATION,
            release_sha256='c' * 64, ledger_tip_sha256=claim, main_dev='1', main_ino='2',
            previous_record_sha256=P.record_sha256(seal()))
        req = P.observe_request(installation_id='installation', predecessor_sha256=claim, boot_id=BOOT,
                                supervisor_invocation_id=INVOCATION)
        P.validate_open_confirmation(observation(req, state='open', record=opened), request=req, record=opened,
                                     deadline=time.monotonic() + 5)
        other = {**opened, 'releaseSha256': 'd' * 64}
        for value in (observation(req, state='open', record=other), observation(req)):
            with self.assertRaises(P.ProofRefused) as caught:
                P.validate_open_confirmation(value, request=req, record=opened, deadline=time.monotonic() + 5)
            self.assertEqual(caught.exception.reason, 'open-unconfirmed')

    def test_witness_configuration_is_exact(self):
        P.validate_witness_config(WITNESS)
        E._witness_key(WITNESS)
        for value in (None, {}, {'publicKeyEd25519': WITNESS['publicKeyEd25519'] + '='},
                      {'publicKeyEd25519': WITNESS['publicKeyEd25519'][:-1] + 'B'}, dict(WITNESS, extra=1)):
            with self.assertRaises(P.ProofRefused):
                P.validate_witness_config(value)
            with self.assertRaises(RuntimeError):
                E._witness_key(value)


class PreauthorizationV2Test(unittest.TestCase):
    bindings = {'bootId': BOOT, 'supervisorInvocation': INVOCATION,
                **{k: 'b' * 64 for k in ('predecessorSha256', 'selectionSha256', 'mainAnchorSha256',
                                         'supervisorManifestSha256', 'handoverSha256')},
                'head': {'position': '0', 'version': '42', 'commitment': 'c' * 64, 'snapshot': 'd' * 64}}

    def test_v2_challenge_is_exact_and_v1_is_unchanged(self):
        ingress = {'nonce': 'e' * 64, 'observeRequestSha256': 'f' * 64}
        value = H.challenge_v2(self.bindings, ingress)
        self.assertEqual((value['protocol'], value['ingress']), (H.PROTOCOL_V2, ingress))
        self.assertEqual(H.parse(H.canonical(value)), value)
        with self.assertRaises(RuntimeError):
            H.validate_challenge(value)
        self.assertEqual(H.challenge(self.bindings)['protocol'], 'POSTA_MAIN_CHECKPOINT_PREAUTHORIZATION_V1')
        self.assertNotIn('ingress', H.challenge(self.bindings))
        for change in ({'ingress': {'nonce': 'e' * 64}}, {'ingress': dict(ingress, extra='x')},
                       {'ingress': dict(ingress, nonce='E' * 64)}, {'protocol': H.PROTOCOL}, {'extra': 1}):
            with self.assertRaises((RuntimeError, TypeError)):
                H.validate_challenge_v2({**value, **change})

    def test_v2_finish_claim_requires_witness_confirmation_echo(self):
        sent = []
        class Peer:
            def __init__(self, reply): self.reply = reply
            def send(self, value): sent.append(value)
            def receive(self): return self.reply
            def check(self): return True
        session = types.SimpleNamespace(open_receipt=lambda sha: {'open': {'ledgerTipSha256': sha}},
                                        confirm_open=lambda value: value == 'confirmed' or (_ for _ in ()).throw(RuntimeError('x')))
        H.finish_claim(Peer({'protocol': H.PROTOCOL_V2, 'op': 'opened', 'claimSha256': 'a' * 64, 'ingress': 'confirmed'}),
                       'a' * 64, ingress=session)
        self.assertEqual(sent[-1]['ingress'], {'open': {'ledgerTipSha256': 'a' * 64}})
        for reply in ({'protocol': H.PROTOCOL_V2, 'op': 'claimed', 'claimSha256': 'a' * 64, 'ingress': 'confirmed'},
                      {'protocol': H.PROTOCOL_V2, 'op': 'opened', 'claimSha256': 'b' * 64, 'ingress': 'confirmed'},
                      {'protocol': H.PROTOCOL_V2, 'op': 'opened', 'claimSha256': 'a' * 64, 'ingress': 'forged'},
                      {'protocol': H.PROTOCOL, 'op': 'claimed', 'claimSha256': 'a' * 64}):
            with self.assertRaises(RuntimeError):
                H.finish_claim(Peer(reply), 'a' * 64, ingress=session)


class ManifestPolicyTest(unittest.TestCase):
    LEGACY = {
        (6, False): '7794e1ce43fdfce5990ee12c2a2eafc4a8a39c97339e669304ddb2c79891e12f',
        (6, True): 'bc21def893573f16478d107e818f17a5242c24533093cd6339aa39dd0befd002',
        (7, False): '175cc1544fa312a38beec3f47cc87a576f49fcc8f957f44792639d2ea182a7da',
        (7, True): '8c0dee4ad4b5f4b6b5646fa244362e39876f4ed0161a861017f89985b4bce579',
        (8, False): '07d2bb99e65d6be0af757838da305ec5dbd0e4796c20bf0dbacf361e978a00c3',
        (8, True): '0be447200b6422457743bb7a02902ad683c2e801bc8d105cfd86aacf54dc388a',
    }

    def manifest(self, version, *, succession=True):
        value = {'version': 1, 'profile': 'RoleProfileV2', 'policyVersion': version,
                 'interpreter': {'path': '/usr/bin/python3.11', 'sha256': 'a' * 64},
                 'sources': {p: 'b' * 64 for p in E.sources_for_policy(version, succession=succession)},
                 'fragments': {p: 'c' * 64 for p in E.fragments_for_policy(version, succession=succession)},
                 'rolePolicy': {'path': E.POLICY, 'sha256': 'd' * 64}}
        if succession:
            value['protocol'] = E.SUCCESSION_PROTOCOL
        if version == 9:
            value['ingressWitness'] = dict(WITNESS)
        return value

    def test_policies_seven_and_eight_are_byte_for_byte_unchanged(self):
        for (version, succession), expected in self.LEGACY.items():
            joined = ('\n'.join(E.sources_for_policy(version, succession=succession)) + '|' +
                      '\n'.join(E.fragments_for_policy(version, succession=succession)))
            self.assertEqual(hashlib.sha256(joined.encode()).hexdigest(), expected)
            self.assertNotIn(E.INGRESS_PROOF, E.sources_for_policy(version, succession=succession))
        with self.assertRaises(RuntimeError):
            E.validate_manifest({**self.manifest(8), 'ingressWitness': dict(WITNESS)})

    def test_policy_nine_pins_proof_module_and_witness_key_only_for_succession(self):
        self.assertEqual(E.INGRESS_PROOF_POLICY, 9)
        self.assertEqual(E.sources_for_policy(9, succession=True), E.sources_for_policy(8, succession=True) + (E.INGRESS_PROOF,))
        self.assertEqual(E.fragments_for_policy(9, succession=True), E.fragments_for_policy(8, succession=True))
        E.validate_manifest(self.manifest(9))
        recovery = {**self.manifest(9), 'protocol': E.RECOVERY_V3_PROTOCOL, 'normalManifestSha256': 'e' * 64,
                    'selectionSha256': 'e' * 64, 'recoveryRequestSha256': 'e' * 64}
        E.validate_manifest(recovery)
        for mutate in (lambda m: m.pop('ingressWitness'), lambda m: m['sources'].pop(E.INGRESS_PROOF),
                       lambda m: m.update(ingressWitness={'publicKeyEd25519': 'x'}), lambda m: m.pop('protocol')):
            bad = copy.deepcopy(self.manifest(9))
            mutate(bad)
            with self.assertRaises(RuntimeError):
                E.validate_manifest(bad)
        with self.assertRaises(RuntimeError):
            E.validate_manifest(self.manifest(9, succession=False))


class Witness:
    """In-process stand-in for the already signature-checked peer response."""

    def __init__(self, record=None, state='sealed'):
        self.record = seal() if record is None and state != 'genesis' else record
        self.state = state
        self.replay = None
        self.confirm = None

    def observe(self, session):
        if self.replay is not None:
            return self.replay
        return observation(session.request, state=self.state, record=self.record)

    def open(self, session, receipt):
        if self.confirm is not None:
            return self.confirm
        record = receipt['open']
        self.state, self.record = 'open', record
        return observation(session.open_request, state='open', record=record)


class BootstrapIngressTest(unittest.TestCase):
    def run_case(self, *, witness=None, marker=None, local_tip=TIP, profile_changes=None, receiver_failures=(),
                 succession=True, deadline=None):
        events = []
        witness = witness or Witness()
        before = (BOOT, INVOCATION)
        stop = types.SimpleNamespace(is_set=lambda: False, wait=lambda _: True)

        class Material:
            request_raw = b'fixture'
            bindings = {}
            request = {'installationId': 'installation', 'mainDev': '1', 'mainIno': '2', 'generationId': 'gen-2',
                       'epochId': 'epoch-2', 'releaseSelectionSha256': 'c' * 64}
            predecessor = {'predecessorSha256': TIP}
            def __init__(self, *_): events.append('material')
            def check_predecessor(self): return True
            def check(self): return True
            def close(self): events.append('material-close')

        class Claim:
            claim_sha256 = '9' * 64
            def check(self): return True
            def close(self): events.append('claim-close')
            def record_ingress_open(self, raw):
                value = P.validate_record(P.parse(raw))
                events.append(('marker', value['kind'], value['ledgerTipSha256']))
                return True

        peer = types.SimpleNamespace(check=lambda: True)

        @contextlib.contextmanager
        def obtain(**kwargs):
            ingress = kwargs['ingress']
            events.append(('observe', set(ingress.challenge())))
            if deadline is not None:
                ingress.deadline = deadline
            ingress.accept(witness.observe(ingress))
            events.append('accepted')
            if kwargs['recheck']() is not True:
                raise RuntimeError('recheck')
            yield peer
            events.append('peer-close')

        def finish(_peer, claim_sha256, ingress=None):
            receipt = ingress.open_receipt(claim_sha256)
            events.append(('open-sent', receipt['open']['ledgerTipSha256']))
            ingress.confirm_open(witness.open(ingress, receipt))
            events.append('open-confirmed')

        class Pair:
            def __init__(self, **_):
                events.append('ingress-pair')
                self.socket_identity = (1, 2, 0, 0, 0o140660)
            def poll(self, **_): return None
            def close(self): events.append('pair-close')

        adapter = types.SimpleNamespace(SuccessionMaterial=Material, obtain_authorization=obtain,
                                        SuccessionPin=H.SuccessionPin, finish_claim=finish)
        ledger = types.SimpleNamespace(claim_succession=lambda *_: (events.append('claim') or Claim()),
                                       inspect_ingress_marker=lambda: {'predecessorSha256': local_tip, 'marker': marker})
        profile = types.SimpleNamespace(succession_adapter=adapter if succession else None, succession_manifest={},
                                        ledger=ledger, allowed_generation_units=(), ingress_pair_class=Pair,
                                        ingress_proof=P, ingress_witness=dict(WITNESS))
        for key, value in (profile_changes or {}).items():
            setattr(profile, key, value)
        calls = []

        def receiver(_profile, owned_pair=None):
            calls.append(owned_pair)
            events.append(('receiver-check', owned_pair is not None))
            if len(calls) in receiver_failures:
                raise RuntimeError('receiver containment unavailable')
            return True

        def notify(message):
            events.append('READY' if message.startswith('READY=1') else 'WATCHDOG')
            return True

        stderr = io.StringIO()
        with patch.object(B, 'identity', return_value=before), \
                patch.object(B, 'inspect_allowlisted_generation', return_value=()), \
                patch.object(B, 'prove_recovery_containment', side_effect=lambda _: events.append('contained')), \
                patch.object(B, '_prove_receiver_contained', side_effect=receiver), \
                patch.object(B, 'prepare', side_effect=lambda *_a, **_k: events.append('prepare') or {'recorded': True, 'admission': False, 'ack': False}), \
                patch.object(B, '_pin_generation', side_effect=AssertionError('legacy pin forbidden')), \
                patch.object(B, '_note_reconciliation', return_value=True), \
                patch.object(B, '_retire_slice_if_present', side_effect=lambda _: events.append('retire')), \
                patch.object(B.subprocess, 'run'), patch.object(B.sys, 'stderr', stderr):
            try:
                result = B.supervise_allowlisted(stop, notify, profile=profile)
            except (RuntimeError, AssertionError) as error:
                result = error
        return events, result, stderr.getvalue()

    def assert_refused_before_claim(self, events, result, stderr, reason):
        self.assertIsInstance(result, RuntimeError)
        self.assertNotIn('claim', events)
        self.assertNotIn('ingress-pair', events)
        self.assertNotIn('READY', events)
        self.assertNotIn('prepare', events)
        if reason is not None:
            self.assertIn(f'ingress proof refused reason={reason}', stderr)

    def test_positive_sealed_witness_orders_claim_open_receiver_checks_and_ready(self):
        events, result, _ = self.run_case()
        self.assertEqual(result, {'stopped': True, 'admission': False, 'ack': False, 'send': False})
        order = ['contained', 'material', 'accepted', 'claim', ('marker', 'open', '9' * 64), ('open-sent', '9' * 64),
                 'open-confirmed', 'peer-close', ('receiver-check', False), 'ingress-pair', ('receiver-check', True), 'READY']
        positions = [events.index(event) for event in order]
        self.assertEqual(positions, sorted(positions))
        self.assertEqual(events.count(('receiver-check', False)), 1)
        self.assertEqual(events.count('claim'), 1)

    def test_refusals_before_claim_name_the_failed_witness_binding(self):
        opened = P.open_record(installation_id='installation', generation_id='gen-1', epoch_id='epoch-1',
            local_generation=PREVIOUS_LOCAL, boot_id=BOOT, supervisor_invocation_id='b' * 32, release_sha256='c' * 64,
            ledger_tip_sha256=TIP, main_dev='1', main_ino='2', previous_record_sha256=None)
        stale = Witness()
        stale.replay = observation(request())
        cases = (
            ('witness-open', dict(witness=Witness(record=opened, state='open'), marker=P.canonical(opened))),
            ('witness-genesis', dict(witness=Witness(state='genesis'))),
            ('ledger-tip-mismatch', dict(witness=Witness(record=seal(ledgerTipSha256='2' * 64)))),
            ('ledger-tip-mismatch', dict(local_tip='3' * 64)),
            ('observation-replay', dict(witness=stale)),
            ('local-terminal-divergent', dict(marker=P.canonical(seal(
                noticeTerminal={'position': '5', 'digest': 'e' * 64}, captureTerminal={'position': '5', 'digest': 'f' * 64})))),
            ('coverage-unknown', dict(witness=Witness(record=seal(coverage='unknown')))),
            ('deadline', dict(deadline=time.monotonic() - 1)),
        )
        for reason, options in cases:
            with self.subTest(reason=reason):
                self.assert_refused_before_claim(*self.run_case(**options), reason)

    def test_sealed_with_matching_local_seal_or_closing_open_marker_starts(self):
        opened = P.open_record(installation_id='installation', generation_id='gen-1', epoch_id='epoch-1',
            local_generation=PREVIOUS_LOCAL, boot_id=BOOT, supervisor_invocation_id='b' * 32, release_sha256='c' * 64,
            ledger_tip_sha256='8' * 64, main_dev='1', main_ino='2', previous_record_sha256=None)
        chained = seal(previousRecordSha256=P.record_sha256(opened))
        for witness, marker in ((Witness(), P.canonical(seal())), (Witness(record=chained), P.canonical(opened))):
            events, result, _ = self.run_case(witness=witness, marker=marker)
            self.assertEqual(result['send'], False)
            self.assertIn('READY', events)

    def test_missing_witness_source_or_unauthenticated_path_refuses_before_containment(self):
        for changes in ({'ingress_proof': None}, {'ingress_witness': None}, {'ingress_witness': {'publicKeyEd25519': 'x'}}):
            events, result, stderr = self.run_case(profile_changes=changes)
            self.assert_refused_before_claim(events, result, stderr, None)
            if changes == {'ingress_proof': None}:
                self.assertIn('reason=witness-unavailable', stderr)
            self.assertNotIn('contained', events)
            self.assertNotIn('material', events)
        events, result, stderr = self.run_case(succession=False)
        self.assert_refused_before_claim(events, result, stderr, None)
        self.assertIn('authenticated succession', str(result))
        self.assertIn('reason=succession-required', stderr)

    def test_receiver_started_between_claim_and_ready_is_refused(self):
        events, result, stderr = self.run_case(receiver_failures=(1,))
        self.assertIsInstance(result, RuntimeError)
        self.assertEqual(events.count('claim'), 1)
        self.assertIn('open-confirmed', events)
        self.assertNotIn('ingress-pair', events)
        self.assertNotIn('READY', events)
        self.assertIn('reason=receiver-containment', stderr)
        events, result, _ = self.run_case(receiver_failures=(2,))
        self.assertIsInstance(result, RuntimeError)
        self.assertIn('ingress-pair', events)
        self.assertIn('pair-close', events)
        self.assertNotIn('READY', events)

    def test_unconfirmed_open_never_creates_the_pair_or_ready(self):
        witness = Witness()
        witness.confirm = observation(request())
        events, result, stderr = self.run_case(witness=witness)
        self.assertIsInstance(result, RuntimeError)
        self.assertEqual(events.count('claim'), 1)
        self.assertNotIn('ingress-pair', events)
        self.assertNotIn('READY', events)
        self.assertIn('reason=observation-replay', stderr)


class ReceiverContainmentTest(unittest.TestCase):
    def containment(self, profile, *, lstat_present=(), active=()):
        queried = []

        def run(arguments, **_):
            unit = arguments[-1]
            queried.append(unit)
            state = 'active' if unit in active else 'inactive'
            return types.SimpleNamespace(stdout=f'LoadState=loaded\nActiveState={state}\nMainPID=0\nControlPID=0\nControlGroup=\n')

        def lstat(path, *args, **kwargs):
            if path in lstat_present:
                return types.SimpleNamespace(st_dev=1, st_ino=2, st_uid=0, st_gid=0, st_mode=0o140660)
            raise FileNotFoundError(path)

        class Done(Exception):
            pass

        with patch.object(B.sys, 'platform', 'linux'), patch.object(B.os, 'geteuid', return_value=0), \
                patch.object(B, '_load_role_policy'), patch.object(B.subprocess, 'run', side_effect=run), \
                patch.object(B.os, 'lstat', side_effect=lstat), \
                patch.object(B, '_verify_host_role_processes', side_effect=Done()):
            try:
                B.prove_recovery_containment(profile)
            except Done:
                return queried, None
            except RuntimeError as error:
                return queried, error
        return queried, None

    def profile(self, ingress):
        value = types.SimpleNamespace(allowed_generation_units=(), configured_generation_units=('posta-receiver.service',),
                                      generation_slice_path='/nonexistent/posta-ingress-proof-test-slice')
        if ingress:
            value.ingress_pair_class = object
        return value

    def test_ingress_profile_adds_receiver_socket_and_requires_absent_paths(self):
        queried, error = self.containment(self.profile(False))
        self.assertIsNone(error)
        self.assertNotIn('posta-receiver.socket', queried)
        self.assertEqual(len(queried), 8)
        queried, error = self.containment(self.profile(True))
        self.assertIsNone(error)
        self.assertEqual(queried[-1], 'posta-receiver.socket')
        self.assertEqual(len(queried), 9)
        for options in ({'active': ('posta-receiver.socket',)}, {'lstat_present': (B.PUBLIC_INTAKE_SOCKET,)},
                        {'lstat_present': (B.INGRESS_PAIR_SOCKET,)}):
            queried, error = self.containment(self.profile(True), **options)
            self.assertEqual(str(error), 'receiver containment unavailable')
        queried, error = self.containment(self.profile(False), lstat_present=(B.PUBLIC_INTAKE_SOCKET,))
        self.assertIsNone(error)

    def test_pre_ready_check_accepts_only_the_owned_pair_socket(self):
        owned = (1, 2, 0, 0, 0o140660)
        present = []

        def lstat(path, *args, **kwargs):
            if path in present:
                return types.SimpleNamespace(st_dev=1, st_ino=2, st_uid=0, st_gid=0, st_mode=0o140660)
            raise FileNotFoundError(path)

        inactive = types.SimpleNamespace(stdout='LoadState=loaded\nActiveState=inactive\nMainPID=0\nControlPID=0\n')
        profile = types.SimpleNamespace(ingress_pair_class=object)
        with patch.object(B.sys, 'platform', 'linux'), patch.object(B.os, 'geteuid', return_value=0), \
                patch.object(B.subprocess, 'run', return_value=inactive), patch.object(B.os, 'lstat', side_effect=lstat):
            present[:] = [B.INGRESS_PAIR_SOCKET]
            self.assertTrue(B._prove_receiver_contained(profile, owned_pair=owned))
            with self.assertRaisesRegex(RuntimeError, 'receiver containment'):
                B._prove_receiver_contained(profile, owned_pair=(1, 3, 0, 0, 0o140660))
            with self.assertRaisesRegex(RuntimeError, 'receiver containment'):
                B._prove_receiver_contained(profile)
            present[:] = [B.PUBLIC_INTAKE_SOCKET]
            with self.assertRaisesRegex(RuntimeError, 'receiver containment'):
                B._prove_receiver_contained(profile, owned_pair=owned)
        self.assertTrue(B._prove_receiver_contained(types.SimpleNamespace()))


if __name__ == '__main__':
    unittest.main()
