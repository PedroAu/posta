import importlib.util
import json
import os
from pathlib import Path
import tempfile
import types
import unittest
import uuid
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
def module(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT/path)
    result = importlib.util.module_from_spec(spec); spec.loader.exec_module(result)
    return result

publisher = module('publisher', 'scripts/publish-supervisor-recovery.py')
ledger = module('ledger', 'scripts/posta_generation_ledger.py')


class RecoveryPublicationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
        self.paths = {name: str(self.root/name) for name in ('manifest','request','main','selection','authority')}
        for name, value in (
            ('manifest', {'version': 2, 'sources': {}, 'policy': {}, 'fragments': {}}),
            ('main', {'installationId': 'install', 'storeId': 'main', 'generationId': 'generation', 'epochId':'epoch', 'mainDev':'1','mainIno':'2'}),
            ('selection', {'release':'release'}), ('authority', {'generation':'generation'})):
            Path(self.paths[name]).write_bytes(publisher._canonical(value))
            Path(self.paths[name]).chmod(0o600)
        ledger._record_at(self.fd, str(uuid.uuid4()), 'a'*32, str(uuid.uuid4()))
        self.contained = True
        self.profile = types.SimpleNamespace(release_verifier=types.SimpleNamespace(close=lambda: None))
        self.bootstrap = types.SimpleNamespace(prove_recovery_containment=lambda profile: self.contained, validate_recovery_material=lambda profile, request: True)
        self.entry = types.SimpleNamespace(load_runtime=self.runtime, capture_chain=self.capture)
        self.patches = [patch.object(ledger, '_open_state_dir', side_effect=lambda: os.dup(self.fd)), patch.object(publisher, '_directory', side_effect=lambda path, owner=0: os.open(path, publisher.FLAGS))]
        for item in self.patches: item.start()

    def capture(self):
        manifest = json.loads(Path(self.paths['manifest']).read_bytes())
        if manifest.get('protocol') == publisher.PROTOCOL:
            self.assertEqual(publisher._sha(Path(self.paths['request']).read_bytes()), manifest['recoveryRequest']['sha256'])
        return manifest

    def runtime(self):
        return self.bootstrap, self.profile, self.capture()

    def tearDown(self):
        for item in self.patches: item.stop()
        os.close(self.fd); self.tmp.cleanup()

    def publish(self):
        return publisher._publish(self.entry, ledger, self.paths, owner=os.getuid())

    def test_publication_retries_identically_and_preserves_manifest(self):
        before = Path(self.paths['manifest']).read_bytes()
        first = self.publish()
        self.assertEqual(self.publish(), first)
        self.assertTrue((self.root/f'publication-manifest-{publisher._sha(before)}.json').exists())
        self.assertEqual(self.capture()['protocol'], publisher.PROTOCOL)

    def test_live_predecessor_prevents_request_publication(self):
        self.contained = False
        with self.assertRaises(RuntimeError): self.publish()
        self.assertFalse(Path(self.paths['request']).exists())

    def test_crash_after_request_retries_same_first_publication(self):
        replace = publisher._replace
        def fail(path, *args, **kwargs):
            if path == self.paths['manifest']: raise OSError('crash')
            return replace(path, *args, **kwargs)
        with patch.object(publisher, '_replace', side_effect=fail):
            with self.assertRaises(OSError): self.publish()
        pending = Path(self.paths['request']).read_bytes()
        self.publish()
        self.assertEqual(Path(self.paths['request']).read_bytes(), pending)
        self.capture()

    def test_successor_publication_crash_restores_only_consumed_request_then_retries(self):
        self.publish()
        first_request = Path(self.paths['request']).read_bytes()
        pin = ledger._claim_recovery_at(self.fd, first_request, str(uuid.uuid4()), 'b'*32, str(uuid.uuid4()), owner=os.getuid())
        pin.close()
        replace = publisher._replace
        def fail(path, *args, **kwargs):
            if path == self.paths['manifest']: raise OSError('crash')
            return replace(path, *args, **kwargs)
        with patch.object(publisher, '_replace', side_effect=fail):
            with self.assertRaises(OSError): self.publish()
        successor = Path(self.paths['request']).read_bytes()
        self.assertNotEqual(successor, first_request)
        self.publish()
        self.assertEqual(successor, Path(self.paths['request']).read_bytes())
        self.capture()


if __name__ == '__main__': unittest.main()
