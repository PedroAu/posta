"""Independent crash/concurrency checks; reuse only local fixture setup."""
import json
import os
from pathlib import Path
import unittest
import uuid
from unittest.mock import patch

import posta_publish_supervisor_recovery_test as fixture

publisher, ledger = fixture.publisher, fixture.ledger


class RecoveryPublicationQATests(unittest.TestCase):
    setUp = fixture.RecoveryPublicationTests.setUp
    tearDown = fixture.RecoveryPublicationTests.tearDown
    capture = fixture.RecoveryPublicationTests.capture
    runtime = fixture.RecoveryPublicationTests.runtime
    publish = fixture.RecoveryPublicationTests.publish

    def test_second_containment_failure_preserves_active_selection(self):
        before = Path(self.paths['manifest']).read_bytes()
        with patch.object(self.bootstrap, 'prove_recovery_containment', side_effect=[True, False]):
            with self.assertRaises(RuntimeError):
                self.publish()
        self.assertEqual(Path(self.paths['manifest']).read_bytes(), before)
        self.assertFalse(Path(self.paths['request']).exists())

    def test_two_process_publishers_cannot_enter_containment_together(self):
        ready_r, ready_w = os.pipe()
        release_r, release_w = os.pipe()
        pid = os.fork()
        if pid == 0:
            os.close(ready_r); os.close(release_w)
            calls = 0
            def contained(profile):
                nonlocal calls
                calls += 1
                if calls == 1:
                    os.write(ready_w, b'1')
                    if os.read(release_r, 1) != b'1':
                        raise RuntimeError('parent unavailable')
                return True
            self.bootstrap.prove_recovery_containment = contained
            try:
                self.publish()
                os._exit(0)
            except BaseException:
                os._exit(1)
        os.close(ready_w); os.close(release_r)
        try:
            self.assertEqual(os.read(ready_r, 1), b'1')
            with patch.object(self.bootstrap, 'prove_recovery_containment') as contained:
                with self.assertRaises(BlockingIOError):
                    self.publish()
                contained.assert_not_called()
        finally:
            os.write(release_w, b'1')
            os.close(release_w); os.close(ready_r)
            status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
        self.assertEqual(status, 0)
        self.capture()

    def test_crash_after_manifest_publication_retries_same_request(self):
        replace = publisher._replace
        def crash(path, *args, **kwargs):
            replace(path, *args, **kwargs)
            if path == self.paths['manifest']:
                raise OSError('reply lost after publication')
        with patch.object(publisher, '_replace', side_effect=crash):
            with self.assertRaises(OSError):
                self.publish()
        request = Path(self.paths['request']).read_bytes()
        manifest = Path(self.paths['manifest']).read_bytes()
        self.publish()
        self.assertEqual(Path(self.paths['request']).read_bytes(), request)
        self.assertEqual(Path(self.paths['manifest']).read_bytes(), manifest)
        self.capture()

    def test_partial_claim_survives_and_blocks_successor(self):
        self.publish()
        request = Path(self.paths['request']).read_bytes()
        predecessor = json.loads(request)['predecessorSha256']
        original_write = os.write
        def partial(fd, data):
            original_write(fd, data[:17])
            raise OSError('writer interrupted')
        with patch.object(ledger.os, 'write', side_effect=partial):
            with self.assertRaises(ledger.LedgerUnavailable):
                ledger._claim_recovery_at(self.fd, request, str(uuid.uuid4()), 'c'*32,
                                          str(uuid.uuid4()), owner=os.getuid())
        target = self.root / f'recovery-{predecessor}.claim.json'
        residual = target.read_bytes()
        self.assertEqual(len(residual), 17)
        with self.assertRaises(ledger.LedgerUnavailable):
            self.publish()
        self.assertEqual(target.read_bytes(), residual)


if __name__ == '__main__':
    unittest.main()
