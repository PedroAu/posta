import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "posta_authority_observer_credential_stage",
    ROOT / "scripts/posta-authority-observer-credential-stage.py",
)
STAGE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(STAGE)


class ObserverCredentialStageTest(unittest.TestCase):
    def test_source_reader_is_stable_bounded_and_rejects_hardlinks(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "credential"
            path.write_bytes(b"secret")
            path.chmod(0o400)
            value = STAGE._read_source(path, 16, expected_uid=os.getuid())
            self.assertEqual(value, b"secret")
            (Path(directory) / "alias").hardlink_to(path)
            with self.assertRaisesRegex(RuntimeError, "staging unavailable"):
                STAGE._read_source(path, 16, expected_uid=os.getuid())

    def test_duplicate_json_fields_and_unprivileged_main_fail_closed(self):
        with self.assertRaisesRegex(RuntimeError, "staging unavailable"):
            STAGE._pairs([("a", 1), ("a", 2)])
        with patch.object(STAGE.sys, "platform", "linux"), \
                patch.object(STAGE.os, "geteuid", return_value=1000), \
                patch.object(STAGE.sys, "argv", ["stage"]):
            with self.assertRaisesRegex(RuntimeError, "staging unavailable"):
                STAGE.main()

    def test_candidate_unit_preserves_stale_state_and_grants_no_capability(self):
        unit = (
            ROOT
            / "infra/aws/candidates/authority-observed-closed"
            / "posta-authority-observer-credentials.service"
        ).read_text(encoding="ascii")
        supervisor = (
            ROOT
            / "infra/aws/candidates/authority-observed-closed"
            / "posta-authority-observed-supervisor.service"
        ).read_text(encoding="ascii")
        self.assertIn("RuntimeDirectoryPreserve=yes", supervisor)
        self.assertIn("CapabilityBoundingSet=\n", unit)
        self.assertIn("LoadCredentialEncrypted=posta-authority-observer-private-key:", unit)
        self.assertIn("ExecStopPost=", unit)
        self.assertIn(" --cleanup\n", unit)
        self.assertNotIn("CAP_DAC_READ_SEARCH", unit)
        helper = (ROOT / "scripts/posta-authority-observer-credential-stage.py").read_text(
            encoding="ascii"
        )
        self.assertNotIn("rmtree", helper)
        self.assertNotIn("systemd-creds", helper)

    def test_cleanup_accepts_only_a_safe_partial_temporary_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory).resolve()
            final = parent / STAGE.GENERATION
            temporary = parent / ".tmp-123"
            temporary.mkdir(mode=0o700)
            partial = temporary / STAGE.NAMES[0]
            partial.write_bytes(b"partial")
            partial.chmod(0o400)
            STAGE.cleanup(
                parent=parent,
                final=final,
                gid=os.getgid(),
                expected_uid=os.getuid(),
            )
            self.assertEqual(list(parent.iterdir()), [])

            unexpected = parent / ".tmp-456"
            unexpected.mkdir(mode=0o700)
            bad = unexpected / "unexpected"
            bad.write_bytes(b"bad")
            bad.chmod(0o400)
            with self.assertRaisesRegex(RuntimeError, "staging unavailable"):
                STAGE.cleanup(
                    parent=parent,
                    final=final,
                    gid=os.getgid(),
                    expected_uid=os.getuid(),
                )


if __name__ == "__main__":
    unittest.main()
