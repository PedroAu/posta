import importlib.util
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "scripts" / "posta-generation-genesis-cold-openat.py"
SPEC = importlib.util.spec_from_file_location("posta_generation_genesis_cold_openat", SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
PACKAGER_SOURCE = ROOT / "scripts" / "package-generation-genesis-cold-release.py"
PACKAGER_SPEC = importlib.util.spec_from_file_location(
    "package_generation_genesis_cold_release_for_openat", PACKAGER_SOURCE
)
PACKAGER = importlib.util.module_from_spec(PACKAGER_SPEC)
PACKAGER_SPEC.loader.exec_module(PACKAGER)
UNIT_SOURCE = (
    ROOT
    / "infra/aws/candidates/paired/posta-coordinator-recovery-generation-genesis-cold-v2.service"
)


def node22_runtime():
    active = Path(
        subprocess.check_output(["node", "-p", "process.execPath"], text=True).strip()
    ).resolve()
    candidates = [active, *Path.home().glob(".nvm/versions/node/v22.*/bin/node")]
    for candidate in candidates:
        try:
            if subprocess.check_output(
                [candidate, "--version"], text=True, timeout=5
            ).startswith("v22."):
                return candidate.resolve()
        except (OSError, subprocess.SubprocessError):
            pass
    raise RuntimeError("Node 22 test runtime unavailable")


NODE22 = node22_runtime()


class GenerationGenesisColdOpenatTest(unittest.TestCase):
    def setUp(self):
        self.temporary = Path(tempfile.mkdtemp(prefix="posta-cold-openat-")).resolve()
        self.installation = self.temporary / "installation"
        self.credentials = self.temporary / "credentials"
        self.candidate_name = "generation-genesis-v2-abcdef"
        self.candidate = self.installation / self.candidate_name
        self.installation.mkdir(mode=0o700)
        self.credentials.mkdir(mode=0o700)
        self.candidate.mkdir(mode=0o700)
        reference = {
            "version": 2,
            "protocol": MODULE.REFERENCE_PROTOCOL,
            "installedCandidateId": self.candidate_name,
            "phaseSealSha256": "a" * 64,
        }
        self._write(
            self.credentials / MODULE.REFERENCE,
            (json.dumps(reference, separators=(",", ":")) + "\n").encode(),
            0o400,
        )
        self._write(self.credentials / MODULE.MAIN_KEY, b"m" * 32, 0o400)
        self._write(self.credentials / MODULE.SPOOL_KEY, b"s" * 32, 0o400)
        for index, (name, _limit, mode) in enumerate(MODULE.FILES):
            self._write(self.candidate / name, f"fixture-{index}\n".encode(), mode)
        os.chmod(self.credentials, 0o500)
        self.installation_fd = os.open(
            self.installation, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        )
        self.credentials_fd = os.open(
            self.credentials, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        )
        self.contract = None
        self.release_contract = None
        self.release_fds = []

    def tearDown(self):
        if self.contract is not None:
            MODULE.close_contract(self.contract)
        if self.release_contract is not None:
            MODULE.close_release_contract(self.release_contract)
        for fd in self.release_fds:
            try:
                os.close(fd)
            except OSError:
                pass
        for fd in (self.installation_fd, self.credentials_fd):
            try:
                os.close(fd)
            except OSError:
                pass
        os.chmod(self.credentials, 0o700)
        for path in sorted(
            self.temporary.rglob("*"), key=lambda item: len(item.parts), reverse=True
        ):
            try:
                if path.is_dir() and not path.is_symlink():
                    os.chmod(path, 0o700)
                elif not path.is_symlink():
                    os.chmod(path, 0o600)
            except OSError:
                pass
        shutil.rmtree(self.temporary)

    @staticmethod
    def _write(path, value, mode):
        path.write_bytes(value)
        os.chmod(path, mode)

    def _prepare(self):
        self.contract = MODULE.prepare_contract(
            self.installation_fd, self.credentials_fd, os.geteuid()
        )
        return self.contract

    def _prepare_release(self):
        releases = self.temporary / "releases"
        releases.mkdir()
        fixed_launcher = self.temporary / "fixed-launcher.py"
        fixed_launcher.write_bytes(SOURCE.read_bytes())
        os.chmod(fixed_launcher, 0o555)
        python = self.temporary / "python3"
        python.write_bytes(Path(sys.executable).resolve().read_bytes())
        os.chmod(python, 0o555)
        unit = self.temporary / "cold.service"
        unit.write_bytes(UNIT_SOURCE.read_bytes())
        os.chmod(unit, 0o644)
        trust = self.temporary / "node22-trust.json"
        self.runtime_trust = trust
        trust.write_bytes(
            PACKAGER._canonical(
                {
                    "version": 1,
                    "protocol": PACKAGER.RUNTIME_TRUST_PROTOCOL,
                    "major": 22,
                    "sha256": [hashlib.sha256(NODE22.read_bytes()).hexdigest()],
                }
            )
        )
        os.chmod(trust, 0o444)
        PACKAGER.build_candidate_test_fixture(
            releases,
            NODE22,
            fixed_launcher,
            trust,
            os.geteuid(),
            "linux",
            "x86_64",
        )
        release = next(releases.iterdir())
        selection = PACKAGER.create_selection_test_fixture(
            release,
            fixed_launcher,
            python,
            unit,
            trust,
            os.geteuid(),
        )
        os.chmod(self.credentials, 0o700)
        self._write(self.credentials / MODULE.SELECTION, selection, 0o400)
        os.chmod(self.credentials, 0o500)
        releases_fd = os.open(
            releases, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        )
        launcher_fd = os.open(fixed_launcher, os.O_RDONLY | os.O_NOFOLLOW)
        python_fd = os.open(python, os.O_RDONLY | os.O_NOFOLLOW)
        unit_fd = os.open(unit, os.O_RDONLY | os.O_NOFOLLOW)
        runtime_trust_fd = os.open(trust, os.O_RDONLY | os.O_NOFOLLOW)
        self.release_fds.extend(
            (releases_fd, launcher_fd, python_fd, unit_fd, runtime_trust_fd)
        )
        override_parent = self.temporary / "systemd-overrides"
        override_parent.mkdir(mode=0o700)
        self.override_paths = (
            str(override_parent / f"{MODULE.UNIT}.d"),
            str(override_parent / MODULE.UNIT),
        )
        self.release_contract = MODULE.prepare_release_contract(
            self.credentials_fd,
            releases_fd,
            launcher_fd,
            python_fd,
            unit_fd,
            os.geteuid(),
            str(fixed_launcher),
            str(python),
            str(unit),
            str(releases),
            "linux",
            "x86_64",
            self.override_paths,
            True,
            runtime_trust_fd,
        )
        return self.release_contract

    def test_prepares_and_revalidates_exact_descriptor_contract(self):
        contract = self._prepare()
        self.assertEqual(len(contract["file_fds"]), 11)
        self.assertTrue(MODULE.revalidate_contract(contract) is None)

    def test_revalidation_rejects_runtime_removed_from_current_trust(self):
        contract = self._prepare_release()
        os.chmod(self.runtime_trust, 0o600)
        self.runtime_trust.write_bytes(
            PACKAGER._canonical(
                {
                    "version": 1,
                    "protocol": PACKAGER.RUNTIME_TRUST_PROTOCOL,
                    "major": 22,
                    "sha256": ["0" * 64],
                }
            )
        )
        os.chmod(self.runtime_trust, 0o444)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.revalidate_release_contract(
                contract,
                self.credentials_fd,
                contract["releases_root_fd"],
            )

    def test_override_matrix_covers_exact_prefix_type_transient_and_generators(self):
        parts = MODULE.UNIT.removesuffix(".service").split("-")
        names = {
            "service.d",
            *(f"{'-'.join(parts[:index])}-.service.d" for index in range(1, len(parts))),
            f"{MODULE.UNIT}.d",
        }
        expected = {
            *(f"{root}/{name}" for root in MODULE.SYSTEMD_DROPIN_ROOTS for name in names),
            f"/run/systemd/transient/{MODULE.UNIT}",
            *(f"{root}/{MODULE.UNIT}" for root in MODULE.GENERATOR_ROOTS),
        }
        self.assertEqual(set(MODULE.UNIT_DROPIN_NAMES), names)
        self.assertEqual(set(MODULE.UNIT_OVERRIDE_PATHS), expected)
        for required in (
            "posta-.service.d",
            "posta-coordinator-.service.d",
            "posta-coordinator-recovery-generation-genesis-cold-.service.d",
            "service.d",
            f"{MODULE.UNIT}.d",
        ):
            self.assertIn(required, names)
        attached_names = (
            "service.d",
            "posta-.service.d",
            "posta-coordinator-.service.d",
            "posta-coordinator-recovery-.service.d",
            "posta-coordinator-recovery-generation-.service.d",
            "posta-coordinator-recovery-generation-genesis-.service.d",
            "posta-coordinator-recovery-generation-genesis-cold-.service.d",
            "posta-coordinator-recovery-generation-genesis-cold-v2.service.d",
        )
        for attached_root in (
            "/etc/systemd/system.attached",
            "/run/systemd/system.attached",
        ):
            for name in attached_names:
                self.assertIn(
                    f"{attached_root}/{name}", MODULE.UNIT_OVERRIDE_PATHS
                )

    def test_rejects_symlink_hardlink_fifo_extra_and_missing_entries(self):
        seal = self.candidate / "generation-genesis.validated.sealed"
        original = seal.read_bytes()
        seal.unlink()
        os.symlink(self.candidate / "genesis-installation.validated", seal)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self._prepare()
        seal.unlink()
        outside = self.temporary / "outside"
        self._write(outside, original, 0o400)
        os.link(outside, seal)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self._prepare()
        seal.unlink()
        outside.unlink()
        os.mkfifo(seal, 0o400)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self._prepare()
        seal.unlink()
        self._write(seal, original, 0o400)
        extra = self.candidate / "unexpected"
        self._write(extra, b"x", 0o400)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self._prepare()
        extra.unlink()
        seal.unlink()
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self._prepare()

    def test_revalidation_rejects_file_and_candidate_edge_replacement(self):
        contract = self._prepare()
        target = self.candidate / "genesis-installation.validated"
        value = target.read_bytes()
        target.unlink()
        self._write(target, value, 0o400)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.revalidate_contract(contract)
        MODULE.close_contract(contract)
        self.contract = None

        target.unlink()
        self._write(target, value, 0o400)
        contract = self._prepare()
        moved = self.installation / "moved"
        self.candidate.rename(moved)
        self.candidate.mkdir(mode=0o700)
        for name, _limit, mode in MODULE.FILES:
            self._write(self.candidate / name, (moved / name).read_bytes(), mode)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.revalidate_contract(contract)

    def test_rejects_writable_credential_and_duplicate_keys(self):
        os.chmod(self.credentials, 0o700)
        os.chmod(self.credentials / MODULE.REFERENCE, 0o600)
        os.chmod(self.credentials, 0o500)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self._prepare()

    def test_release_selection_pins_manifest_launcher_python_node_and_bundle(self):
        contract = self._prepare_release()
        self.assertEqual(
            set(contract["artifact_fds"]), set(MODULE.RELEASE_ARTIFACTS)
        )
        MODULE.revalidate_release_contract(
            contract,
            contract["credential_directory_fd"],
            contract["releases_root_fd"],
        )
        manifest, _identity = MODULE._read_file(
            contract["manifest_fd"], (os.geteuid(),), 0o444, 65_536
        )
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE._strict_release_manifest(manifest, "linux", "arm64")

    def test_release_revalidation_rejects_manifest_inode_replacement(self):
        contract = self._prepare_release()
        release = next((self.temporary / "releases").iterdir())
        manifest = release / "release-manifest.json"
        value = manifest.read_bytes()
        os.chmod(release, 0o755)
        os.chmod(manifest, 0o644)
        manifest.unlink()
        manifest.write_bytes(value)
        os.chmod(manifest, 0o444)
        os.chmod(release, 0o555)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.revalidate_release_contract(
                contract,
                contract["credential_directory_fd"],
                contract["releases_root_fd"],
            )

    def test_release_revalidation_rejects_unit_inode_replacement(self):
        contract = self._prepare_release()
        unit = self.temporary / "cold.service"
        value = unit.read_bytes()
        unit.unlink()
        unit.write_bytes(value)
        os.chmod(unit, 0o644)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.revalidate_release_contract(
                contract,
                contract["credential_directory_fd"],
                contract["releases_root_fd"],
            )

    def test_release_revalidation_rejects_dropin_and_transient_override(self):
        contract = self._prepare_release()
        dropin = Path(self.override_paths[0])
        dropin.mkdir(mode=0o700)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.revalidate_release_contract(
                contract,
                contract["credential_directory_fd"],
                contract["releases_root_fd"],
            )
        dropin.rmdir()
        transient = Path(self.override_paths[1])
        transient.write_text("override")
        os.chmod(transient, 0o600)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            MODULE.revalidate_release_contract(
                contract,
                contract["credential_directory_fd"],
                contract["releases_root_fd"],
            )
        os.chmod(self.credentials, 0o700)
        os.chmod(self.credentials / MODULE.REFERENCE, 0o400)
        (self.credentials / MODULE.SPOOL_KEY).unlink()
        self._write(self.credentials / MODULE.SPOOL_KEY, b"m" * 32, 0o400)
        os.chmod(self.credentials, 0o500)
        with self.assertRaisesRegex(RuntimeError, "unavailable"):
            self._prepare()

    def test_exec_contract_maps_fixed_descriptors_before_execve(self):
        program = textwrap.dedent(
            """
            import os
            from tests.posta_generation_genesis_cold_openat_test import (
                GenerationGenesisColdOpenatTest,
                MODULE,
            )

            case = GenerationGenesisColdOpenatTest(
                methodName="test_prepares_and_revalidates_exact_descriptor_contract"
            )
            case.setUp()
            original_execve = MODULE.os.execve
            original_listdir = MODULE.os.listdir
            try:
                release_contract = case._prepare_release()
                contract = case._prepare()
                os.environ["INVOCATION_ID"] = "a" * 32

                def reached(executable, argv, environment):
                    assert executable == f"/proc/self/fd/{MODULE.FD_NODE}"
                    assert argv == (
                        f"/proc/self/fd/{MODULE.FD_NODE}",
                        f"/proc/self/fd/{MODULE.FD_BUNDLE}",
                    )
                    assert environment["INVOCATION_ID"] == "a" * 32
                    MODULE._revalidate_fixed(contract)
                    MODULE._revalidate_release_fixed(release_contract)
                    scenario = os.environ["POSTA_EDGE_SCENARIO"]
                    if scenario == "candidate":
                        moved = case.installation / "candidate-after-exec"
                        case.candidate.rename(moved)
                        case.candidate.mkdir(mode=0o700)
                        for name, _limit, mode in MODULE.FILES:
                            case._write(
                                case.candidate / name,
                                (moved / name).read_bytes(),
                                mode,
                            )
                    elif scenario == "entry":
                        target = case.candidate / "genesis-installation.validated"
                        value = target.read_bytes()
                        target.unlink()
                        case._write(target, value, 0o400)
                    if scenario != "baseline":
                        try:
                            MODULE._revalidate_fixed(contract)
                        except RuntimeError as error:
                            assert "unavailable" in str(error)
                        else:
                            raise AssertionError("post-exec edge replacement accepted")
                    raise RuntimeError("execve reached")

                MODULE.os.execve = reached
                MODULE.os.listdir = lambda path: (
                    [] if path == "/proc/self/fd" else original_listdir(path)
                )
                try:
                    MODULE._exec_contract(contract, release_contract)
                except RuntimeError as error:
                    assert str(error) == "execve reached"
                else:
                    raise AssertionError("execve was not reached")
                case.contract = None
                case.release_contract = None
            finally:
                MODULE.os.execve = original_execve
                MODULE.os.listdir = original_listdir
                for fd in range(MODULE.FD_INSTALLATION_ROOT, MODULE.FD_LAST + 1):
                    try:
                        os.close(fd)
                    except OSError:
                        pass
                case.tearDown()
            """
        )
        for scenario in ("baseline", "candidate", "entry"):
            result = subprocess.run(
                [sys.executable, "-c", program],
                cwd=ROOT,
                env={**os.environ, "POSTA_EDGE_SCENARIO": scenario},
                text=True,
                capture_output=True,
                timeout=10,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
