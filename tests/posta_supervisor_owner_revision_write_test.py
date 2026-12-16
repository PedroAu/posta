"""Explicit FD6 grants for sealed owner review, independent of release selection."""
from unittest import TestCase
from unittest.mock import Mock, patch

from scripts.posta_supervisor_owner_revision import (
    OwnerRevisionLiveNegotiation, OwnerRevisionWriteNegotiation, recovery_request_digest,
    validate_live_launcher, validate_write_launcher,
)
from tests.posta_supervisor_owner_revision_test import IDENTITY, LIVE, LAUNCH as CLOSED_LAUNCH


PROTOCOL = 'POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V3'
LAUNCH = dict(CLOSED_LAUNCH, protocol=PROTOCOL)
RUNTIME = dict(LAUNCH, phase='runtime', requestId='e' * 32)
# Independent vectors from operationalAuthAuthorityId, campaignRevisionAuthorityId
# and Node SHA-256 over the recursively sorted launcher frame including LF.
OP_UUID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
LOGIN = 'e32b0c8a1710109d9b6f2eb888a76a17647367c51abaf98b4331d2ff68f010ad'
LOGOUT = '830a3e63d56b74688b56828dc602feb6582278af6013758661656df79e0c88a6'
REVISION = '7806e6b4ef160d198bb2515623056e8bf84e2e18f2fa402ed956a876a8f5ba6f'
SELECTION_HASH = '01da88b73a065ac270ce3d90fa84660120f03662eb5a33bd8d4be5c4f4453e84'
NORMAL_HASH = '45d465482252b11ff6ca1231bb523500bd025816e988d256468214efa332a24d'
# Each direction has distinct recovery request and launcher hashes.
RECOVERY_HASHES = {
    'reconcile-committed': ('7a7085e146460e0e6aa8d80e7a2fb47f4807e09b66b88f62bb1107cb5b1894e0',
                            '53fd335d1bf440fa9b2eb7aab20d615e331f12f684670cdce1db4d050e77fca9'),
    'reconcile-uncommitted': ('e68788f8a63a0229e11da6f3ed54132d1691f7862d37c99f0ef0c4450ea44d30',
                              '8bb6c3c0304934a51ea04a0afeca2fa6ae32dc292b96d03d0a1dc6b0ca01e44b'),
}
PINS = dict(operationId=REVISION, operationUuid=OP_UUID, requestDigest='b' * 64)
BEGIN = dict(protocol=PROTOCOL, op='begin', requestId='a' * 32,
             operationKind='campaign-revision', action='review', **PINS)
RECONCILE = dict(BEGIN, operationKind='reconcile-committed', action='reconcile')
RECOVERY = dict(mode='recovery', recovery_request_sha256=RECOVERY_HASHES['reconcile-committed'][0],
                recovery=dict(PINS, operationKind='reconcile-committed'))


def sample(elapsed=0, error=1000):
    real = 1_000_000_000_000 + elapsed
    return dict(source='linux-adjtimex', bootId=IDENTITY['bootId'], kernelState=0, kernelStatus=0,
                realtimeNs=str(real), monotonicNs=str(10000 + elapsed), maxErrorNs=str(error),
                lowerNs=str(real - error), upperNs=str(real + error))


def end(grant, n=1):
    return dict(protocol=PROTOCOL, op='end', requestId=f'{n:032x}',
                operationId=grant['operationId'], scopeId=grant['scopeId'])


class OwnerRevisionWriteTests(TestCase):
    def session(self, recovery=False, sampler=None, *, kind='reconcile-committed'):
        self.clock = sampler or Mock()
        if not sampler:
            self.clock.sample.return_value = sample()
        digest, launcher_hash = RECOVERY_HASHES[kind] if recovery else (None, NORMAL_HASH)
        options = (dict(mode='recovery', recovery_request_sha256=digest, recovery=dict(PINS, operationKind=kind))
                   if recovery else dict(mode='normal', clock_sampler=self.clock))
        owner = OwnerRevisionWriteNegotiation(LIVE, **options)
        launcher = owner.respond(LAUNCH, IDENTITY, LIVE)
        mode = options['mode']
        stamp = validate_write_launcher(LAUNCH, launcher, LIVE, mode=mode, recovery_request_sha256=digest)
        self.assertEqual(stamp, launcher_hash)
        runtime = owner.respond(RUNTIME, IDENTITY, LIVE)
        self.binding = dict(identity=IDENTITY, selectionSha256=SELECTION_HASH, launcherSha256=stamp,
                            mode=mode, recoveryRequestSha256=digest, pairVerified=True,
                            ack=False, deletePermitted=False, send=False)
        self.assertEqual(runtime, dict(RUNTIME, **self.binding, profile='owner-test-v1', grant=False))
        return owner

    def revoked(self, owner):
        with self.assertRaises(RuntimeError):
            owner.check(IDENTITY, LIVE)
        for request in (LAUNCH, RUNTIME, BEGIN):
            with self.assertRaises(RuntimeError):
                owner.respond(request, IDENTITY, LIVE)

    def reject(self, owner, request, identity=IDENTITY, selection=LIVE):
        with self.assertRaises(RuntimeError):
            owner.respond(request, identity, selection)
        self.revoked(owner)

    def test_mode_is_explicit_on_both_sides_and_cannot_downgrade(self):
        for options in (dict(mode='closed'), dict(mode='normal'), dict(mode='normal', clock_sampler=Mock(), recovery=PINS),
                        dict(mode='normal', clock_sampler=Mock(), recovery_request_sha256='f'*64),
                        dict(RECOVERY, recovery=None), dict(RECOVERY, recovery_request_sha256=None),
                        dict(RECOVERY, clock_sampler=Mock()), dict(RECOVERY, recovery=dict(PINS, operationId='0'*64))):
            with self.subTest(options=options), self.assertRaises(RuntimeError):
                OwnerRevisionWriteNegotiation(LIVE, **options)
        self.reject(OwnerRevisionLiveNegotiation(LIVE), LAUNCH)
        for request in (CLOSED_LAUNCH, BEGIN, RUNTIME, dict(LAUNCH, mode='normal')):
            self.reject(OwnerRevisionWriteNegotiation(LIVE, mode='normal', clock_sampler=Mock()), request)
        owner = OwnerRevisionWriteNegotiation(LIVE, mode='normal', clock_sampler=Mock())
        reply = owner.respond(LAUNCH, IDENTITY, LIVE)
        with self.assertRaises(RuntimeError):
            validate_live_launcher(CLOSED_LAUNCH, reply, LIVE)
        for change in (dict(grant=0), dict(ack=True), dict(pairVerified=True), dict(profile='other'),
                       dict(mode='recovery', recoveryRequestSha256='f'*64), dict(launcherSha256=NORMAL_HASH),
                       dict(protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V2')):
            with self.assertRaises(RuntimeError):
                validate_write_launcher(LAUNCH, dict(reply, **change), LIVE, mode='normal')
        self.reject(owner, BEGIN)

    def test_serial_normal_grants_are_bound_timed_and_never_authorize_send(self):
        for action, operation_id in (('review', REVISION), ('approve', REVISION),
                                     ('auth.login', LOGIN), ('auth.logout', LOGOUT)):
            owner = self.session()
            kind = 'campaign-revision' if operation_id == REVISION else 'auth-session'
            first = dict(BEGIN, operationKind=kind, action=action, operationId=operation_id)
            grant = owner.respond(first, IDENTITY, LIVE)
            self.assertRegex(grant['scopeId'], r'^[0-9a-f]{64}$')
            self.assertEqual(grant, dict(first, **self.binding, scopeId=grant['scopeId'], grant=True, clock=sample()))
            grant['clock']['lowerNs'] = '9'
            grant['identity']['scopeInode'] = 1
            self.assertTrue(owner.check(IDENTITY, LIVE))
            finish = end(grant)
            self.assertEqual(owner.respond(finish, IDENTITY, LIVE), dict(finish, **self.binding, ended=True, grant=False))
            self.assertEqual(self.clock.sample.call_count, 3)
            retry = owner.respond(dict(first, requestId='c'*32), IDENTITY, LIVE)
            self.assertNotEqual(grant['scopeId'], retry['scopeId'])
            self.reject(owner, end(grant, 2))

    def test_only_matching_uuid_digest_kind_and_scope_may_advance(self):
        for change in (dict(operationId=LOGIN), dict(operationKind='queue-operation'), dict(operationKind='auth-session'),
                       dict(operationUuid=OP_UUID.upper()), dict(operationUuid=IDENTITY['bootId']),
                       dict(action='send'), dict(requestDigest='A'*64), dict(requestDigest=True),
                       dict(requestId=RUNTIME['requestId']), dict(requestId=LAUNCH['requestId']),
                       dict(extra=True), dict(protocol=CLOSED_LAUNCH['protocol']), dict(op='clock')):
            with self.subTest(change=change):
                self.reject(self.session(), dict(BEGIN, **change))
                self.clock.sample.assert_not_called()
        for missing in BEGIN:
            self.reject(self.session(), {key:v for key,v in BEGIN.items() if key != missing})
        for change in (dict(operationId=LOGIN), dict(requestId=BEGIN['requestId']), dict(scopeId='0'*64),
                       dict(grant=False), dict(op='begin')):
            owner = self.session()
            grant = owner.respond(BEGIN, IDENTITY, LIVE)
            self.reject(owner, dict(end(grant), **change))
        for change in (dict(action='approve'), dict(requestDigest='0'*64), dict(requestId='a'*32)):
            owner = self.session()
            grant = owner.respond(BEGIN, IDENTITY, LIVE)
            owner.respond(end(grant), IDENTITY, LIVE)
            self.reject(owner, dict(dict(BEGIN, requestId='c'*32), **change))

    def test_pair_or_selection_drift_during_or_between_grants_is_terminal(self):
        for identity, selection in ((dict(IDENTITY, senderInode=7), LIVE), (dict(IDENTITY, scopeInode=7), LIVE),
                                    (dict(IDENTITY, coordinatorInode=7), LIVE), (dict(IDENTITY, releaseSha256='d'*64), LIVE),
                                    (IDENTITY, dict(LIVE, activeMainIno='4')),
                                    (IDENTITY, dict(LIVE, archive=dict(LIVE['archive'], actor='owner:2')))):
            self.reject(self.session(), BEGIN, identity, selection)
            owner = self.session()
            grant = owner.respond(BEGIN, IDENTITY, LIVE)
            self.reject(owner, end(grant), identity, selection)
            owner = self.session()
            owner.respond(BEGIN, IDENTITY, LIVE)
            with self.assertRaises(RuntimeError):
                owner.check(identity, selection)
            self.revoked(owner)
        owner = self.session()
        owner.respond(BEGIN, IDENTITY, LIVE)
        self.reject(owner, dict(BEGIN, requestId='c'*32))

    def test_recovery_reconciles_one_pinned_operation_only(self):
        for kind in ('reconcile-committed', 'reconcile-uncommitted'):
            owner = self.session(recovery=True, kind=kind)
            request = dict(RECONCILE, operationKind=kind)
            grant = owner.respond(request, IDENTITY, LIVE)
            self.assertEqual(grant, dict(request, **self.binding, scopeId=grant['scopeId'], clock=None, grant=True))
            self.assertTrue(owner.check(IDENTITY, LIVE))
            finish = end(grant)
            self.assertEqual(owner.respond(finish, IDENTITY, LIVE), dict(finish, **self.binding, ended=True, grant=False))
            self.clock.sample.assert_not_called()
            self.assertTrue(owner.check(IDENTITY, LIVE))
            self.assertTrue(owner.check(IDENTITY, LIVE))
            self.reject(owner, dict(request, requestId='c'*32))
        for bad in (BEGIN, dict(RECONCILE, action='approve'), dict(RECONCILE, requestDigest='1'*64),
                    dict(RECONCILE, operationId=LOGIN), dict(RECONCILE, operationUuid=IDENTITY['bootId']),
                    dict(RECONCILE, operationKind='recovery-barrier')):
            self.reject(self.session(recovery=True), bad)
        self.reject(self.session(), RECONCILE)

    def test_recovery_receipt_is_monitored_until_disconnect_without_rearming(self):
        def spent():
            owner = self.session(recovery=True)
            grant = owner.respond(RECONCILE, IDENTITY, LIVE)
            owner.respond(end(grant), IDENTITY, LIVE)
            self.assertTrue(owner.check(IDENTITY, LIVE))
            return owner
        for identity, selection in ((dict(IDENTITY, senderInode=7), LIVE), (IDENTITY, dict(LIVE, activeMainIno='4'))):
            owner = spent()
            with self.assertRaises(RuntimeError):
                owner.check(identity, selection)
            self.revoked(owner)
        for frame in (LAUNCH, RUNTIME, BEGIN, dict(RECONCILE, op='end')):
            self.reject(spent(), dict(frame, requestId='c'*32))
        owner = spent()
        owner.close()
        self.revoked(owner)

    def test_recovery_decision_rejects_changed_direction_selection_and_unpinned_fields(self):
        for kind, (digest, _) in RECOVERY_HASHES.items():
            pins = dict(PINS, operationKind=kind)
            self.assertEqual(recovery_request_digest(LIVE, pins), digest)
            reverse = next(direction for direction in RECOVERY_HASHES if direction != kind)
            with self.assertRaises(RuntimeError):
                OwnerRevisionWriteNegotiation(LIVE, mode='recovery', recovery_request_sha256=digest,
                                              recovery=dict(pins, operationKind=reverse))
            self.reject(self.session(recovery=True, kind=kind), dict(RECONCILE, operationKind=reverse))
            for changed in (dict(LIVE, activeMainIno='4'),
                            dict(LIVE, archive=dict(LIVE['archive'], anchorSha256='3'*64))):
                self.assertNotEqual(recovery_request_digest(changed, pins), digest)
                with self.assertRaises(RuntimeError):
                    OwnerRevisionWriteNegotiation(changed, mode='recovery', recovery_request_sha256=digest,
                                                  recovery=pins)
            for bad in (PINS, dict(pins, extra=True), dict(pins, operationKind='recovery-barrier'),
                        dict(pins, operationKind=None), dict(pins, requestDigest='0')):
                with self.assertRaises(RuntimeError):
                    recovery_request_digest(LIVE, bad)
            invalid = dict(pins, operationId='0'*64)
            with self.assertRaises(RuntimeError):
                OwnerRevisionWriteNegotiation(LIVE, mode='recovery', recovery=invalid,
                                              recovery_request_sha256=recovery_request_digest(LIVE, invalid))

    def test_no_grant_on_missing_invalid_or_untrusted_time(self):
        for bad in (None, dict(sample(), extra=False), dict(sample(), source='wall'),
                    dict(sample(), kernelStatus=0x40), dict(sample(), kernelStatus=0x1000),
                    dict(sample(), kernelState=True), dict(sample(), kernelState=5), dict(sample(), maxErrorNs='01'),
                    dict(sample(), lowerNs='0'), dict(sample(), bootId=IDENTITY['localGeneration'])):
            owner = self.session()
            self.clock.sample.return_value = bad
            self.reject(owner, BEGIN)

    def test_lost_clock_expiry_or_wider_uncertainty_revokes_before_end_and_at_idle_poll(self):
        for bad in (RuntimeError(), sample(60_000_000_000), sample(-1), sample(10, 1001),
                    dict(sample(5), bootId=IDENTITY['localGeneration'])):
            for polling in (True, False):
                owner = self.session()
                self.clock.sample.side_effect = [sample(), bad]
                grant = owner.respond(BEGIN, IDENTITY, LIVE)
                with self.assertRaises(RuntimeError):
                    if polling:
                        owner.check(IDENTITY, LIVE)
                    else:
                        owner.respond(end(grant), IDENTITY, LIVE)
                self.revoked(owner)
        owner = self.session()
        self.clock.sample.side_effect = [sample(), sample(20), sample(10)]
        grant = owner.respond(BEGIN, IDENTITY, LIVE)
        self.assertTrue(owner.check(IDENTITY, LIVE))
        self.reject(owner, end(grant))

    def test_local_expiry_and_close_during_sampling_are_terminal(self):
        for recovery in (True, False):
            owner = self.session(recovery)
            with patch('scripts.posta_supervisor_owner_revision.time.monotonic_ns', return_value=5) as tick:
                grant = owner.respond(RECONCILE if recovery else BEGIN, IDENTITY, LIVE)
                tick.return_value = 60_000_000_005
                self.reject(owner, end(grant))
        owner = self.session()
        self.clock.sample.side_effect = lambda: (owner.close(), sample())[1]
        self.reject(owner, BEGIN)
