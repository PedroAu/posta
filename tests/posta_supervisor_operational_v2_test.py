import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location('supervisor_v2_entry',
    Path(__file__).resolve().parents[1] / 'scripts/posta-supervisor-operational-v2.py')
entry = importlib.util.module_from_spec(spec)
spec.loader.exec_module(entry)


def manifest():
    return {'version': 1, 'profile': 'RoleProfileV2', 'policyVersion': 4,
            'interpreter': {'path': '/usr/bin/python3.11', 'sha256': 'a' * 64},
            'sources': {path: 'b' * 64 for path in entry.SOURCES},
            'fragments': {path: 'c' * 64 for path in entry.FRAGMENTS},
            'rolePolicy': {'path': entry.POLICY, 'sha256': 'd' * 64}}


class SupervisorV2EntryTest(unittest.TestCase):
    def test_measured_read_requires_exact_size_and_eof_even_on_short_reads(self):
        raw = b'node' * 50000
        real_read = os.read
        with tempfile.TemporaryFile() as stream, patch.object(entry, '_protected'):
            stream.write(raw)
            stream.seek(0)
            fd = stream.fileno()
            with patch.object(entry.os, 'read', wraps=real_read) as read:
                self.assertEqual(entry._read_fd(fd, len(raw))[0], raw)
                self.assertEqual([item.args[1] for item in read.call_args_list], [len(raw), 1])
            stream.seek(0)
            with patch.object(entry.os, 'read', side_effect=lambda f, n: real_read(f, min(n, 2048))):
                self.assertEqual(entry._read_fd(fd, len(raw))[0], raw)
            for chunks in ([raw, b'x'], [raw[:-1], b'']):
                with patch.object(entry.os, 'read', side_effect=chunks), self.assertRaises(RuntimeError):
                    entry._read_fd(fd, len(raw))
            with self.assertRaises(RuntimeError):
                entry._read_fd(fd, len(raw) - 1)

    def test_identity_refresh_binds_stat_and_file_boundary_without_copying_executable(self):
        raw = b'x' * (2 * 1024 * 1024 + 17)
        with tempfile.TemporaryFile() as stream, patch.object(entry, '_protected'):
            stream.write(raw)
            stream.seek(0)
            fd = stream.fileno()
            with patch.object(entry.os, 'pread', wraps=os.pread) as read:
                self.assertEqual(entry._read_fd(fd, len(raw), capture=False), (None, entry._identity(os.fstat(fd))))
                read.assert_called_once_with(fd, 2, len(raw) - 1)
                self.assertEqual(stream.tell(), 0)
            for boundary in (b'', b'xx'):
                with patch.object(entry.os, 'pread', return_value=boundary), self.assertRaises(RuntimeError):
                    entry._read_fd(fd, len(raw), capture=False)
            with self.assertRaises(RuntimeError):
                entry._read_fd(fd, len(raw) - 1, capture=False)
            def change(*args):
                os.fchmod(fd, 0o400)
                return b'x'
            with patch.object(entry.os, 'pread', side_effect=change), self.assertRaises(RuntimeError):
                entry._read_fd(fd, len(raw), capture=False)

    def test_recovery_manifest_requires_fixed_pinned_request_and_exact_variant(self):
        payload = manifest()
        payload.update(protocol=entry.RECOVERY_PROTOCOL,
                       recoveryRequest={'path': entry.RECOVERY_REQUEST, 'sha256': 'e' * 64})
        self.assertIs(entry.validate_manifest(payload), payload)
        for change in (lambda p: p.pop('protocol'),
                       lambda p: p['recoveryRequest'].update(path='/tmp/request.json'),
                       lambda p: p['recoveryRequest'].update(sha256='0' * 64),
                       lambda p: p['recoveryRequest'].update(command='restart'),
                       lambda p: p.update(protocol='POSTA_SUPERVISOR_V2_RECOVERY_V0')):
            altered = copy.deepcopy(payload)
            change(altered)
            with self.assertRaises(RuntimeError):
                entry.validate_manifest(altered)

    def test_exact_manifest_rejects_legacy_partial_sets_aliases_and_bool_versions(self):
        valid = manifest()
        self.assertIs(entry.validate_manifest(valid), valid)
        mutations = [lambda p: p.update(version=True), lambda p: p.update(policyVersion=3),
                     lambda p: p.update(profile='legacy'), lambda p: p.update(protocol='unexpected'),
                     lambda p: p['sources'].pop(entry.PROFILE),
                     lambda p: p['fragments'].pop(entry.FRAGMENTS[-1]),
                     lambda p: p['rolePolicy'].update(path='/tmp/policy.json'),
                     lambda p: p['interpreter'].update(path='/usr/../bin/python'),
                     lambda p: p['interpreter'].update(path=entry.ENTRY),
                     lambda p: p['sources'].update({entry.ENTRY: '0' * 64})]
        for mutation in mutations:
            value = copy.deepcopy(valid)
            mutation(value)
            with self.subTest(value=value), self.assertRaises(RuntimeError): entry.validate_manifest(value)

    def test_duplicate_keys_nonfinite_and_invalid_encoding_rejected(self):
        for raw in (b'{"version":1,"version":1}', b'{"x":NaN}', b'\xff'):
            with self.subTest(raw=raw), self.assertRaises(RuntimeError): entry.parse_json(raw)

    def test_protected_files_reject_writable_shared_link_and_owner(self):
        value = dict(st_mode=0o100444, st_uid=0, st_gid=0, st_nlink=1)
        entry._protected(SimpleNamespace(**value))
        for updates in ({'st_uid': 42}, {'st_gid': 42}, {'st_mode': 0o100464},
                        {'st_nlink': 2}, {'st_mode': 0o120444}):
            with self.subTest(updates=updates), self.assertRaises(RuntimeError):
                entry._protected(SimpleNamespace(**(value | updates)))

    def test_capture_rechecks_every_path_and_rejects_manifest_drift(self):
        payload = manifest()
        paths = (*entry.SOURCES, *entry.FRAGMENTS, entry.POLICY, payload['interpreter']['path'])
        data = {path: path.encode() for path in paths}
        for key in ('sources', 'fragments'):
            for path in payload[key]: payload[key][path] = hashlib.sha256(data[path]).hexdigest()
        payload['rolePolicy']['sha256'] = hashlib.sha256(data[entry.POLICY]).hexdigest()
        payload['interpreter']['sha256'] = hashlib.sha256(data[payload['interpreter']['path']]).hexdigest()
        data[entry.MANIFEST] = json.dumps(payload).encode()
        identity = (1, 2, 0, 0, 0o100444, 1, 100, 1, 1)
        calls = []
        def read(path, limit=entry._LIMIT):
            calls.append(path)
            return data[path], identity
        with patch.object(entry, 'read_protected', side_effect=read), \
                patch.object(entry.os, 'open', return_value=91), patch.object(entry.os, 'close'), \
                patch.object(entry, '_read_fd', return_value=(data[payload['interpreter']['path']], identity)):
            observed, captured = entry.capture_chain()
            self.assertEqual(observed, payload)
            self.assertEqual(captured[entry.PROFILE], data[entry.PROFILE])
            self.assertTrue(all(calls.count(path) == 2 for path in data))
            calls.clear()
            def drift(path, limit=entry._LIMIT):
                raw, ident = read(path, limit)
                if path == entry.MANIFEST and calls.count(path) == 2: return raw + b' ', ident
                return raw, ident
            with patch.object(entry, 'read_protected', side_effect=drift):
                with self.assertRaises(RuntimeError): entry.capture_chain()

    def test_no_module_executes_until_all_sources_have_been_verified(self):
        with patch.object(entry, 'capture_chain', side_effect=RuntimeError('bad chain')), \
                patch.object(entry, '_module') as execute:
            with self.assertRaises(RuntimeError): entry.load_runtime()
            execute.assert_not_called()

    def test_loaded_modules_use_captured_bytes_without_import_path_reopen(self):
        payload = manifest()
        captured = {
            entry.SCOPE: b'class OperationScopeServer: pass\n',
            entry.CLOCK: b'class KernelClock: pass\n',
            entry.LEDGER: b'identity = "ledger"\n',
            entry.BOOTSTRAP: b'identity = "bootstrap"\n',
            entry.PROFILE: b'class RoleProfileV2:\n def __init__(self, *, chain_verifier, ledger, release_verifier):\n  self.ledger=ledger\n  self.verifier=chain_verifier\n  self.release_verifier=release_verifier\n',
            entry.LAUNCHER: b'identity = "launcher"\n',
            entry.RELEASE: b'class ReleaseVerifier:\n def __init__(self, **kwargs):\n  self.launcher=kwargs["launcher"]\n def close(self): pass\n',
        }
        with patch.object(entry, 'capture_chain', return_value=(payload, captured)), \
                patch.object(entry, 'read_protected', side_effect=AssertionError('reopened')):
            bootstrap, profile, result = entry.load_runtime()
            self.assertEqual(bootstrap.identity, 'bootstrap')
            self.assertEqual(profile.ledger.identity, 'ledger')
            self.assertEqual(profile.verifier(), (payload, captured))
            changed = copy.deepcopy(payload)
            changed['sources'][entry.ENTRY] = 'e' * 64
            with patch.object(entry, 'capture_chain', return_value=(changed, captured)):
                with self.assertRaises(RuntimeError): profile.verifier()
            self.assertIs(result, payload)

    def test_main_refuses_unprivileged_extra_args_and_stopped_startup(self):
        for platform, uid, gid, argv in (('darwin', 0, 0, ['entry']), ('linux', 1, 0, ['entry']),
                                         ('linux', 0, 1, ['entry']), ('linux', 0, 0, ['entry', '--v2'])):
            with patch.object(entry.sys, 'platform', platform), patch.object(entry.os, 'geteuid', return_value=uid), \
                    patch.object(entry.os, 'getegid', return_value=gid), patch.object(entry.sys, 'argv', argv), \
                    patch.object(entry, 'load_runtime') as load:
                with self.assertRaises(RuntimeError): entry.main()
                load.assert_not_called()


if __name__ == '__main__': unittest.main()
