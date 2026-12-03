import importlib.util
import copy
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
v3_entry = module('v3_recovery_entry', 'scripts/posta-supervisor-operational-v2.py')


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


class V3RecoveryPublicationTests(RecoveryPublicationTests):
    def setUp(self):
        super().setUp()
        normal = {'version':1, 'profile':'RoleProfileV2', 'policyVersion':6,
                  'protocol':v3_entry.SUCCESSION_PROTOCOL,
                  'interpreter':{'path':'/usr/bin/python3.11','sha256':'a'*64},
                  'sources':{p:'b'*64 for p in v3_entry.sources_for_policy(6,succession=True)},
                  'fragments':{p:'c'*64 for p in v3_entry.fragments_for_policy(6,succession=True)},
                  'rolePolicy':{'path':v3_entry.POLICY,'sha256':'d'*64}}
        normal_raw=publisher._canonical(normal)
        Path(self.paths['manifest']).write_bytes(normal_raw)
        self.references={v3_entry.NORMAL_MANIFEST:(normal_raw,(1,2)),
                         v3_entry.CHECKPOINT_SELECTION:(publisher._canonical({'protocol':'POSTA_MAIN_CHECKPOINT_ADMINISTRATIVE_SELECTION_V1','supervisorManifestSha256':publisher._sha(normal_raw)}),(1,3))}
        self.entry.__dict__.update(NORMAL_MANIFEST=v3_entry.NORMAL_MANIFEST,CHECKPOINT_SELECTION=v3_entry.CHECKPOINT_SELECTION,
            read_recovery_material=lambda path:self.references[path],parse_json=v3_entry.parse_json,
            validate_manifest=v3_entry.validate_manifest,validate_recovery_delta=v3_entry.validate_recovery_delta)

    def capture(self):
        manifest=super().capture()
        if manifest.get('protocol')==publisher.V3_PROTOCOL:
            v3_entry.validate_manifest(manifest)
            v3_entry.validate_recovery_delta(manifest,self.references[v3_entry.NORMAL_MANIFEST][0],self.references[v3_entry.CHECKPOINT_SELECTION][0])
            self.assertEqual(manifest['recoveryRequestSha256'],publisher._sha(Path(self.paths['request']).read_bytes()))
        return manifest

    def test_publication_retries_identically_and_preserves_manifest(self):
        before=Path(self.paths['manifest']).read_bytes()
        first=self.publish()
        self.assertEqual(self.publish(),first)
        self.assertEqual(self.references[v3_entry.NORMAL_MANIFEST][0],before)
        self.assertEqual(self.capture()['protocol'],publisher.V3_PROTOCOL)

    def test_hash_matching_archive_cannot_authorize_changed_recovery_delta(self):
        self.publish()
        manifest=self.capture()
        for key in ('sources','fragments','rolePolicy','interpreter'):
            bad=copy.deepcopy(manifest)
            nested=next(iter(bad[key])) if key in ('sources','fragments') else 'sha256'
            bad[key][nested]='e'*64
            v3_entry.validate_manifest(bad)
            with self.assertRaises(RuntimeError):
                v3_entry.validate_recovery_delta(bad,self.references[v3_entry.NORMAL_MANIFEST][0],self.references[v3_entry.CHECKPOINT_SELECTION][0])

    def test_archive_inode_changed_before_publication_is_refused(self):
        old_capture=self.entry.capture_chain
        def changed():
            result=old_capture()
            raw,_=self.references[v3_entry.NORMAL_MANIFEST]
            self.references[v3_entry.NORMAL_MANIFEST]=(raw,(1,99))
            return result
        self.entry.capture_chain=changed
        with self.assertRaises(RuntimeError):self.publish()
        self.assertFalse(Path(self.paths['request']).exists())

    def test_selection_old_hash_and_unknown_variants_are_refused(self):
        self.publish()
        manifest=self.capture()
        for change in ({'selectionSha256':'f'*64},{'normalManifestSha256':'f'*64},
                       {'recoveryRequest':{'path':v3_entry.RECOVERY_REQUEST,'sha256':'e'*64}},
                       {'protocol':v3_entry.RECOVERY_PROTOCOL}):
            altered={**manifest,**change}
            with self.assertRaises(RuntimeError):
                v3_entry.validate_manifest(altered)
                v3_entry.validate_recovery_delta(altered,self.references[v3_entry.NORMAL_MANIFEST][0],self.references[v3_entry.CHECKPOINT_SELECTION][0])


if __name__ == '__main__': unittest.main()
