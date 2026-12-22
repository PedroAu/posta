#!/usr/bin/env python3
"""Lot S4b-4b-2: the supervisor and writer candidate units match the paths policy 11 uses.

Static checks only (no systemd): the runtime directories the supervisor unit creates hold the
arbitration lock and the two sockets; the attempt ledger stays writable but is never created by
systemd; nothing in the supervisor unit strips CAP_SYS_ADMIN or setns; and the writer unit can reach
the arbitration lock its launcher opens.
"""
import importlib.util
from pathlib import Path
import os
import unittest

ROOT = Path(__file__).resolve().parents[1]
SUPERVISOR_UNIT = ROOT / 'infra/aws/candidates/operational-v2/posta-coordinator-supervisor.service'
WRITER_UNIT = ROOT / 'infra/aws/candidates/owner-ses-writer/posta-owner-ses-writer.service'


def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SESSION = load('units_session', 'scripts/posta_supervisor_owner_ses_session.py')
LAUNCHER = load('units_launcher', 'scripts/posta-owner-ses-writer-openat.py')
WRITER = load('units_writer', 'scripts/posta_owner_ses_tls_writer.py')


def properties(path):
    """key -> list of values of the active (non-comment) assignments, in order."""
    values = {}
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith(('#', ';', '[')):
            continue
        key, _, value = line.partition('=')
        key, value = key.strip(), value.strip()
        if not value:
            values.pop(key, None)  # systemd: an empty assignment resets the list
            values.setdefault(key, []).append('')  # ...but the key is still set, so "forbidden key" tests see it
            continue
        values.setdefault(key, []).append(value)
    return values


def words(values):
    return [word for value in values for word in value.split()]


class SupervisorUnitTest(unittest.TestCase):
    def setUp(self):
        self.unit = properties(SUPERVISOR_UNIT)

    def test_runtime_directories_hold_the_lock_and_the_sockets(self):
        runtime = {'/run/' + name for name in words(self.unit.get('RuntimeDirectory', []))}
        for path in (SESSION.ARBITRATION_PATH, SESSION.HANDOFF_SOCKET, SESSION.WRITER_SOCKET):
            self.assertIn(os.path.dirname(path), runtime, path)
        # Traversable by the writer's launcher and the sender (other accounts).
        self.assertEqual(self.unit.get('RuntimeDirectoryMode'), ['0755'])
        # A later empty RuntimeDirectory= would reset the list in systemd: exactly one assignment is allowed.
        self.assertEqual(len(self.unit.get('RuntimeDirectory', [])), 1)
        # The lock is created under this umask, hence the explicit fchmod in ArbitrationOwner.
        self.assertEqual(self.unit.get('UMask'), ['0077'])

    def test_the_ledger_is_writable_but_never_created_by_systemd(self):
        ledger = SESSION.LEDGER_PATH
        writable = [path.lstrip('-') for path in words(self.unit.get('ReadWritePaths', []))]
        self.assertTrue(any(ledger == path or ledger.startswith(path.rstrip('/') + '/') for path in writable),
                        writable)
        for key in ('StateDirectory', 'CacheDirectory', 'LogsDirectory', 'ConfigurationDirectory'):
            self.assertNotIn(key, self.unit, key)

    def test_nothing_strips_sys_admin_or_setns(self):
        for key in ('CapabilityBoundingSet', 'AmbientCapabilities', 'SystemCallFilter', 'RestrictNamespaces',
                    'RestrictAddressFamilies', 'PrivateNetwork', 'IPAddressDeny', 'SocketBindDeny', 'ProtectProc',
                    'User', 'DynamicUser', 'PrivateUsers'):
            self.assertNotIn(key, self.unit, key)

    def test_no_placeholder_token_remains(self):
        for values in self.unit.values():
            for value in values:
                self.assertNotIn('@', value)


class WriterUnitTest(unittest.TestCase):
    def test_launcher_writer_and_session_share_one_lock_path(self):
        self.assertEqual(LAUNCHER.ARBITRATION, SESSION.ARBITRATION_PATH)
        self.assertEqual(WRITER.PRODUCTION_ARBITRATION, SESSION.ARBITRATION_PATH)

    def test_the_writer_unit_can_reach_the_lock_and_the_broker(self):
        unit = properties(WRITER_UNIT)
        blocked = [path.lstrip('-') for path in words(unit.get('InaccessiblePaths', []))]
        for path in (SESSION.ARBITRATION_PATH, SESSION.WRITER_SOCKET):
            for hidden in blocked:
                self.assertFalse(path == hidden or path.startswith(hidden.rstrip('/') + '/'), (path, hidden))
        self.assertIn('posta-coordinator-supervisor.service', words(unit.get('BindsTo', [])))
        # Nothing may replace or hide /run for the writer: the launcher reaches the lock and the broker there.
        for key in ('TemporaryFileSystem', 'BindPaths', 'BindReadOnlyPaths', 'RootDirectory', 'RootImage'):
            self.assertNotIn(key, unit, key)


if __name__ == '__main__':
    unittest.main()
