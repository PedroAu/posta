"""Owner profile derivation and selector hardening for the lab launcher."""
import hashlib
import json
import os
from pathlib import Path
import socket
import tempfile
from unittest import TestCase
from unittest.mock import Mock

from scripts.posta_supervisor_owner_launcher import (
    V4, V5, canonical_owner_anchor_bytes, select_owner_negotiation, select_owner_profile_from_anchor)
from scripts.posta_supervisor_owner_revision import OwnerRevisionWriteNegotiation
from tests.posta_supervisor_owner_revision_test import LIVE

# Produced by the Node encoders (tests/owner-anchor-canonical-vector.test.mjs).
VECTORS = json.loads((Path(__file__).parent / 'fixtures/owner-anchor-canonical-vectors.json').read_text())


def selection_for(canonical):
    archive = dict(LIVE['archive'], anchorSha256=hashlib.sha256(canonical).hexdigest())
    return dict(LIVE, archive=archive)


class AnchorProfileTests(TestCase):
    def test_python_encoding_matches_the_node_vectors(self):
        for name, profile in (('v4', V4), ('v5', V5)):
            vector = VECTORS[name]
            canonical = vector['canonical'].encode('ascii')
            self.assertEqual(canonical_owner_anchor_bytes(vector['anchor']), canonical)
            self.assertEqual(hashlib.sha256(canonical).hexdigest(), vector['sha256'])
            self.assertEqual(select_owner_profile_from_anchor(canonical, selection_for(canonical)), profile)

    def test_selection_digest_must_match_the_anchor_bytes(self):
        canonical = VECTORS['v5']['canonical'].encode('ascii')
        other = VECTORS['v4']['canonical'].encode('ascii')
        for chosen, anchor in ((selection_for(other), canonical), (selection_for(canonical), other)):
            with self.assertRaises(RuntimeError):
                select_owner_profile_from_anchor(anchor, chosen)
        for bad in ({}, dict(LIVE, archive=dict(LIVE['archive'], anchorSha256=None)), None):
            with self.assertRaises(RuntimeError):
                select_owner_profile_from_anchor(canonical, bad)

    def test_non_canonical_or_foreign_anchors_are_refused(self):
        v5 = json.loads(json.dumps(VECTORS['v5']['anchor']))
        variants = []
        variants.append(dict(reversed(list(v5.items()))))
        variants.append(dict(v5, protocol='POSTA_INTAKE_MAIN_ANCHOR_V3'))
        variants.append({key: value for key, value in v5.items() if key != 'lookupKeyId'})
        variants.append(dict(v5, extra='x'))
        variants.append(dict(v5, maxRows=True))
        variants.append(dict(v5, maxRows=2**53))
        variants.append(dict(v5, ownerEmail='owner\u00e9@example.invalid'))
        variants.append(dict(v5, genesis=dict(reversed(list(v5['genesis'].items())))))
        for anchor in variants:
            with self.assertRaises(RuntimeError):
                canonical_owner_anchor_bytes(anchor)
        canonical = VECTORS['v5']['canonical'].encode('ascii')
        spaced = canonical.replace(b',"installationId"', b', "installationId"', 1)
        duplicate = canonical.replace(b'"storeId":"main",', b'"storeId":"main","storeId":"main",', 1)
        for raw in (spaced, duplicate, canonical.rstrip(b'\n'), canonical + b'\n', b'{', b'', b'\xff'):
            with self.assertRaises(RuntimeError):
                select_owner_profile_from_anchor(raw, selection_for(raw))
        with self.assertRaises(RuntimeError):
            select_owner_profile_from_anchor(canonical.decode(), selection_for(canonical))
        # A V5 anchor with another session profile is refused even when canonical.
        foreign = canonical_owner_anchor_bytes(dict(v5, sessionProfile='owner-session-v5'))
        with self.assertRaises(RuntimeError):
            select_owner_profile_from_anchor(foreign, selection_for(foreign))

    def test_forced_profile_that_disagrees_with_the_anchor_is_refused(self):
        clock = Mock()
        peer, other = socket.socketpair()
        self.addCleanup(peer.close)
        self.addCleanup(other.close)
        v4 = VECTORS['v4']['canonical'].encode('ascii')
        v5 = VECTORS['v5']['canonical'].encode('ascii')
        with self.assertRaises(RuntimeError):
            select_owner_negotiation(V5, selection_for(v4), clock_sampler=clock, channel=peer,
                                     limit_path='/limit.sqlite', anchor_bytes=v4)
        with self.assertRaises(RuntimeError):
            select_owner_negotiation(V4, selection_for(v5), clock_sampler=clock, anchor_bytes=v5)


class SelectorHardeningTests(TestCase):
    def setUp(self):
        self.clock = Mock()
        self.peer, self.other = socket.socketpair()
        self.addCleanup(self.peer.close)
        self.addCleanup(self.other.close)

    def select(self, **options):
        return select_owner_negotiation(V5, LIVE, clock_sampler=self.clock, **options)

    def test_valid_v5_pair_is_charged_and_v5_only(self):
        owner = self.select(channel=self.peer, limit_path='/limit.sqlite')
        self.assertIsInstance(owner, OwnerRevisionWriteNegotiation)
        self.assertIs(owner._v5_only, True)

    def test_closed_or_non_socket_channel_is_a_runtime_error(self):
        closed, _ = socket.socketpair()
        closed.close()
        descriptor, path = tempfile.mkstemp()
        self.addCleanup(os.unlink, path)
        with os.fdopen(descriptor) as regular:
            for channel in (closed, regular):
                with self.assertRaises(RuntimeError):
                    self.select(channel=channel, limit_path='/limit.sqlite')
        stale = Mock(fileno=Mock(return_value=10**9))
        broken = Mock(fileno=Mock(side_effect=OSError('closed')))
        wrong = Mock(fileno=Mock(return_value='3'))
        for channel in (stale, broken, wrong):
            with self.assertRaises(RuntimeError):
                self.select(channel=channel, limit_path='/limit.sqlite')

    def test_bad_limit_paths_are_runtime_errors(self):
        for path in ('', b'', 'a\0b', 3, None, object()):
            with self.assertRaises(RuntimeError):
                self.select(channel=self.peer, limit_path=path)

    def test_non_boolean_v5_only_is_refused(self):
        for value in (1, 'yes', None, 0):
            with self.assertRaises(RuntimeError):
                OwnerRevisionWriteNegotiation.for_http_login(
                    LIVE, clock_sampler=self.clock, channel=self.peer, limit_path='/limit.sqlite', v5_only=value)
