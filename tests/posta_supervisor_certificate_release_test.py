import hashlib
import importlib.util
import json
import pathlib
import stat
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


module = load('certificate_verifier_test', 'scripts/posta_supervisor_certificate_release.py')
base = load('certificate_base_test', 'scripts/posta_supervisor_release_v2.py')


class CertificateVerifierTest(unittest.TestCase):
    def setUp(self):
        self.files = {module.SERVICE: b'service', module.TRANSPORT: b'transport',
                      module.PAIR: b'pair', module.CONFIG: b'config', module.UNIT: b'unit'}
        for pin, target in module.PINS.items():
            self.files[pin] = (hashlib.sha256(self.files[target]).hexdigest() + '\n').encode()
        self.files[module.SELECTION] = json.dumps({'pythonSha256': 'a' * 64}).encode()
        self.manifest = {'sources': {}, 'fragments': {}}
        for path, raw in self.files.items():
            if path != module.SELECTION:
                self.manifest['fragments' if path == module.UNIT else 'sources'][path] = hashlib.sha256(raw).hexdigest()

    def read(self, path, limit):
        mode = 0o444 if path in (module.SERVICE, module.TRANSPORT, module.PAIR) else 0o644
        raw = self.files[path]
        return raw, (1, 2, 0, 0, stat.S_IFREG | mode, 1, len(raw), 1, 1)

    def verifier(self):
        return module.CertificateReleaseVerifier(read_protected=self.read, manifest=self.manifest,
                                                  captured=self.files, base_release_module=base)

    def test_pins_and_live_file_drift_fail_closed(self):
        verifier = self.verifier()
        self.assertEqual(verifier.artifact_sha256, hashlib.sha256(b'service').hexdigest())
        self.files[module.TRANSPORT] = b'changed'
        with self.assertRaises(RuntimeError):
            verifier._check_files()

    def test_pin_mismatch_fails_at_construction(self):
        self.files[next(iter(module.PINS))] = b'0' * 64 + b'\n'
        path = next(iter(module.PINS))
        self.manifest['sources'][path] = hashlib.sha256(self.files[path]).hexdigest()
        with self.assertRaises(RuntimeError):
            self.verifier()

    def test_starting_skips_only_fd33_and_running_requires_it(self):
        verifier = self.verifier()
        uid = mock.Mock(pw_uid=123)
        gid = mock.Mock(gr_gid=456)
        with mock.patch.object(module.pwd, 'getpwnam', return_value=uid), \
             mock.patch.object(module.grp, 'getgrnam', return_value=gid), \
             mock.patch.object(verifier, '_proc_stat', return_value=(1, 12345)), \
             mock.patch.object(verifier, '_proc_status_ids', return_value=(123, 456)), \
             mock.patch.object(verifier, '_verify_python_executable'), \
             mock.patch.object(verifier, '_proc_cmdline', return_value=['/usr/bin/python3', '-I', '-B', module.SERVICE]), \
             mock.patch.object(verifier, '_socket_fd', side_effect=RuntimeError('missing fd')):
            self.assertTrue(verifier.verify_certificate_process(100, starting=True))
            with self.assertRaises(RuntimeError):
                verifier.verify_certificate_process(100)


if __name__ == '__main__':
    unittest.main()
