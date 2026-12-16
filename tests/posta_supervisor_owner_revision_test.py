import unittest

from scripts.posta_supervisor_owner_revision import (
    OwnerRevisionNegotiation, selection_sha256, validate_launcher,
    OwnerRevisionLiveNegotiation, live_selection_sha256, validate_live_launcher,
)


SELECTION = dict(
    installationId='i-1', tenantId='tenant', generationId='g', epochId='e', policyVersion='v1.0',
    storeId='main', mainDev='0', mainIno='18446744073709551615', actor='owner:1', campaign='camp:1',
    schemaVersion='0019', checkpointVersion=2,
    planSha256='c629cc6c706cb25253a7a64a17f87d23cec6403c2341ab43aad4a235aa2ec068',
    catalogueSha256='f4b3ee8336e76a7fded887699c9716589c6de3ccf6950dc7b92ebbef38bc7084',
    anchorSha256='a' * 64, originSha256='b' * 64)
IDENTITY = dict(
    localGeneration='11111111-1111-4111-b111-111111111111',
    bootId='22222222-2222-4222-8222-222222222222',
    supervisorInvocationId='3' * 32, senderInvocationId='4' * 32, coordinatorInvocationId='5' * 32,
    senderInode=100, coordinatorInode=101, scopeInode=2**53 - 1, releaseSha256='c' * 64)
LAUNCH = dict(protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_V1', op='mode',
              phase='launcher', requestId='d' * 32)
RUNTIME = dict(LAUNCH, phase='runtime', requestId='e' * 32)
# Independent Node SHA-256 vectors for recursively sorted JSON followed by LF.
SELECTION_HASH = '385bee099a57efce542893bc81437be0fd42abc732d4a4d65b2b3c65703b6fb1'
LAUNCH_HASH = 'b6b89df613b8a7e3b162bc5e89e72d40510f893d6b4b9d88e7bb94b296d3452b'
REPLY = dict(LAUNCH, protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V1',
             profile='owner-test-v1', mode='closed', identity=IDENTITY, pairVerified=False,
             grant=False, ack=False, send=False, deletePermitted=False,
             selectionSha256=SELECTION_HASH, launcherSha256=None)


class OwnerRevisionTest(unittest.TestCase):
    def assert_revoked(self, session):
        with self.assertRaises(RuntimeError):
            session.check(IDENTITY, SELECTION)
        for request in (LAUNCH, RUNTIME):
            with self.assertRaises(RuntimeError):
                session.respond(request, IDENTITY, SELECTION)

    def test_closed_exact_replies_bind_selection_and_launcher(self):
        reordered = dict(reversed(list(SELECTION.items())))
        self.assertEqual(selection_sha256(reordered), SELECTION_HASH)
        session = OwnerRevisionNegotiation(reordered)
        launcher = session.respond(LAUNCH, IDENTITY, SELECTION)
        self.assertEqual(launcher, REPLY)
        self.assertEqual(validate_launcher(LAUNCH, launcher, reordered), LAUNCH_HASH)
        runtime = session.respond(RUNTIME, IDENTITY.copy(), reordered)
        self.assertEqual(runtime, dict(REPLY, phase='runtime', requestId=RUNTIME['requestId'],
                                       launcherSha256=LAUNCH_HASH, pairVerified=True))
        for response in (launcher, runtime):
            for key in ('grant', 'ack', 'send', 'deletePermitted'):
                self.assertIs(response[key], False)
        for _ in range(2):
            self.assertIs(session.check(IDENTITY.copy(), SELECTION.copy()), True)
        session.close()
        session.close()
        self.assert_revoked(session)

    def test_snapshots_do_not_alias_caller_input_or_response(self):
        selection, identity, request = SELECTION.copy(), IDENTITY.copy(), LAUNCH.copy()
        session = OwnerRevisionNegotiation(selection)
        selection['tenantId'] = 'other'
        launcher = session.respond(request, identity, SELECTION)
        request['requestId'] = RUNTIME['requestId']
        identity['scopeInode'] = 13
        self.assertEqual(launcher, REPLY)
        launcher['identity']['scopeInode'] = 14
        launcher['grant'] = True
        runtime = session.respond(RUNTIME, IDENTITY, SELECTION)
        self.assertEqual(runtime['launcherSha256'], LAUNCH_HASH)
        runtime['identity']['releaseSha256'] = '0' * 64
        self.assertTrue(session.check(IDENTITY, SELECTION))

    def test_replay_wrong_phase_and_unexpected_requests_are_terminal(self):
        for prior, invalid in (
            ((), RUNTIME), ((), dict(LAUNCH, op='begin')), ((), dict(LAUNCH, phase='other')),
            ((), dict(LAUNCH, identity=IDENTITY)), ((), dict(LAUNCH, requestId='F' * 32)),
            ((), dict(LAUNCH, requestId='a' * 31)), ((), dict(LAUNCH, protocol=REPLY['protocol'])),
            ((LAUNCH,), dict(LAUNCH, requestId='f' * 32)),
            ((LAUNCH,), dict(RUNTIME, requestId=LAUNCH['requestId'])),
            ((LAUNCH,), dict(RUNTIME, op='clock')), ((LAUNCH,), dict(RUNTIME, grant=False)),
            ((LAUNCH, RUNTIME), dict(RUNTIME, requestId='0' * 32)),
        ):
            with self.subTest(request=invalid):
                session = OwnerRevisionNegotiation(SELECTION)
                for request in prior:
                    session.respond(request, IDENTITY, SELECTION)
                with self.assertRaises(RuntimeError):
                    session.respond(invalid, IDENTITY, SELECTION)
                self.assert_revoked(session)

    def test_monitor_cannot_skip_either_phase(self):
        for prior in ((), (LAUNCH,)):
            session = OwnerRevisionNegotiation(SELECTION)
            for request in prior:
                session.respond(request, IDENTITY, SELECTION)
            self.assert_revoked(session)

    def test_changed_material_revokes_session_at_every_observation(self):
        for step in ('launcher', 'runtime', 'monitor'):
            for changed in (dict(SELECTION, actor='other'), dict(SELECTION, anchorSha256='1' * 64),
                            dict(SELECTION, mainIno='41'), dict(SELECTION, campaign='other'), None):
                with self.subTest(step=step, changed=changed):
                    self.reject_observation(step, IDENTITY, changed)
            for change in (dict(scopeInode=1), dict(senderInode=2), dict(coordinatorInode=3),
                           dict(coordinatorInvocationId='1' * 32), dict(releaseSha256='9' * 64),
                           dict(localGeneration=IDENTITY['bootId'])):
                if step != 'launcher':
                    with self.subTest(step=step, change=change):
                        self.reject_observation(step, dict(IDENTITY, **change), SELECTION)
            self.reject_observation(step, None, SELECTION)

    def reject_observation(self, step, identity, selection):
        session = OwnerRevisionNegotiation(SELECTION)
        if step != 'launcher':
            session.respond(LAUNCH, IDENTITY, SELECTION)
        if step == 'monitor':
            session.respond(RUNTIME, IDENTITY, SELECTION)
        with self.assertRaises(RuntimeError):
            if step == 'monitor':
                session.check(identity, selection)
            else:
                session.respond(LAUNCH if step == 'launcher' else RUNTIME, identity, selection)
        self.assert_revoked(session)

    def test_strict_selection_catalogue_and_numeric_boundaries(self):
        for change in (
            dict(extra=True), dict(storeId='MAIN'), dict(installationId=''), dict(policyVersion='v:1'),
            dict(tenantId='ação'), dict(epochId='e\n'), dict(generationId='a' * 129),
            dict(actor='a b'), dict(campaign='c' * 129), dict(mainDev=0), dict(mainDev='00'),
            dict(mainIno='0'), dict(mainIno='-1'), dict(mainIno='01'), dict(mainIno=str(2**64)),
            dict(mainDev=str(2**64)), dict(mainDev='９'), dict(schemaVersion='0018'),
            dict(checkpointVersion=2.0), dict(checkpointVersion=True), dict(planSha256='1' * 64),
            dict(catalogueSha256='2' * 64), dict(anchorSha256='A' * 64), dict(originSha256='a' * 63),
        ):
            with self.subTest(change=change), self.assertRaises(RuntimeError):
                OwnerRevisionNegotiation(dict(SELECTION, **change))
        for key in SELECTION:
            incomplete = SELECTION.copy()
            del incomplete[key]
            with self.subTest(missing=key), self.assertRaises(RuntimeError):
                selection_sha256(incomplete)

    def test_strict_identity_on_both_sides(self):
        for change in (
            dict(extra=False), dict(bootId=IDENTITY['bootId'].replace('-4', '-5')),
            dict(localGeneration=IDENTITY['localGeneration'].replace('-b', '-7')),
            dict(senderInvocationId='F' * 32), dict(supervisorInvocationId=IDENTITY['senderInvocationId']),
            dict(coordinatorInvocationId='a' * 33), dict(scopeInode=True), dict(coordinatorInode=100),
            dict(senderInode=0), dict(senderInode=100.0), dict(scopeInode=2**53), dict(releaseSha256=[]),
        ):
            with self.subTest(change=change):
                identity = dict(IDENTITY, **change)
                self.reject_observation('launcher', identity, SELECTION)
                with self.assertRaises(RuntimeError):
                    validate_launcher(LAUNCH, dict(REPLY, identity=identity), SELECTION)

    def test_launcher_rejects_other_versions_flags_shapes_and_bindings(self):
        for change in (
            dict(protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_V4'),
            dict(protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_V5'),
            dict(protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_V6'),
            dict(profile='other'), dict(mode='normal'), dict(phase='runtime'), dict(op='begin'),
            dict(requestId='0' * 32), dict(grant=True), dict(ack=0), dict(send=0.0),
            dict(deletePermitted=True), dict(pairVerified=True), dict(launcherSha256=LAUNCH_HASH),
            dict(selectionSha256='0' * 64), dict(extra=None),
        ):
            with self.subTest(change=change), self.assertRaises(RuntimeError):
                validate_launcher(LAUNCH, dict(REPLY, **change), SELECTION)
        for key in REPLY:
            incomplete = REPLY.copy()
            del incomplete[key]
            with self.subTest(missing=key), self.assertRaises(RuntimeError):
                validate_launcher(LAUNCH, incomplete, SELECTION)
        with self.assertRaises(RuntimeError):
            validate_launcher(RUNTIME, REPLY, SELECTION)
        with self.assertRaises(RuntimeError):
            validate_launcher(LAUNCH, REPLY, dict(SELECTION, tenantId='other'))


LIVE = dict(archive=SELECTION, activeMainDev='0', activeMainIno='18446744073709551614')


class OwnerRevisionLiveTest(unittest.TestCase):
    def test_both_files_are_pinned_and_version_is_explicit(self):
        session = OwnerRevisionLiveNegotiation(LIVE)
        first = session.respond(LAUNCH, IDENTITY, LIVE)
        self.assertEqual(first, dict(REPLY, protocol='POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V2',
                                     selectionSha256=live_selection_sha256(LIVE)))
        handoff = validate_live_launcher(LAUNCH, first, LIVE)
        second = session.respond(RUNTIME, IDENTITY, dict(reversed(list(LIVE.items()))))
        self.assertEqual(second, dict(first, phase='runtime', requestId=RUNTIME['requestId'],
                                      launcherSha256=handoff, pairVerified=True))
        self.assertTrue(session.check(IDENTITY, LIVE))
        with self.assertRaises(RuntimeError):
            validate_launcher(LAUNCH, first, SELECTION)
        with self.assertRaises(RuntimeError):
            validate_live_launcher(LAUNCH, REPLY, LIVE)
        with self.assertRaises(RuntimeError):
            OwnerRevisionNegotiation(LIVE)

    def test_no_alias_or_ambiguous_selection(self):
        for bad in (SELECTION, dict(LIVE, extra=False), dict(LIVE, activeMainDev=0),
                    dict(LIVE, activeMainIno=SELECTION['mainIno']), dict(LIVE, activeMainIno='0'),
                    dict(LIVE, activeMainIno='01'), dict(LIVE, activeMainDev=str(2**64)),
                    dict(LIVE, archive=dict(SELECTION, schemaVersion='0018'))):
            with self.subTest(selection=bad), self.assertRaises(RuntimeError):
                OwnerRevisionLiveNegotiation(bad)

    def test_drift_of_either_file_is_terminal(self):
        for change in (dict(activeMainDev='1'), dict(activeMainIno='1'),
                       dict(archive=dict(SELECTION, mainIno='1')),
                       dict(archive=dict(SELECTION, tenantId='other'))):
            for monitor in (False, True):
                session = OwnerRevisionLiveNegotiation(LIVE)
                session.respond(LAUNCH, IDENTITY, LIVE)
                if monitor:
                    session.respond(RUNTIME, IDENTITY, LIVE)
                with self.assertRaises(RuntimeError):
                    if monitor:
                        session.check(IDENTITY, dict(LIVE, **change))
                    else:
                        session.respond(RUNTIME, IDENTITY, dict(LIVE, **change))
                with self.assertRaises(RuntimeError):
                    session.check(IDENTITY, LIVE)
                with self.assertRaises(RuntimeError):
                    session.respond(RUNTIME, IDENTITY, LIVE)
