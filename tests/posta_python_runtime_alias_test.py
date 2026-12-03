import importlib.util
import os
from pathlib import Path
import stat
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "scripts" / "install-intake-coordinator-release.py"
SPEC = importlib.util.spec_from_file_location("posta_install_runtime_alias_tested", SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(MODULE)


class PythonRuntimeAliasTest(unittest.TestCase):
    def setUp(self):
        self.uid = os.getuid()
        self.gid = os.getgid()

    def _tree(self, root):
        for relative in ("usr/bin", "usr/lib", "runtime"):
            path = root / relative
            path.mkdir(parents=True, exist_ok=True)
            os.chmod(path, 0o755)
        os.chmod(root, 0o700)

    def _target(self, root, relative="runtime/python-real", value=b"python-runtime\n", mode=0o755):
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(value)
        os.chmod(path, mode)
        return path

    def _open_root(self, root):
        return os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)

    def _capture(self, root, target=None, parts=("usr", "bin", "python3")):
        target = self._target(root) if target is None else target
        root_fd = self._open_root(root)
        kernel_fd = os.open(target, os.O_RDONLY | os.O_CLOEXEC)
        return root_fd, kernel_fd, MODULE._capture_python_interpreter(
            root_fd, parts, kernel_fd, self.uid, self.gid
        )

    def test_relative_absolute_and_chained_aliases_read_real_bytes(self):
        cases = (
            ("../lib/python-real", "usr/lib/python-real"),
            ("/runtime/python-real", "runtime/python-real"),
        )
        for link_target, target_relative in cases:
            with self.subTest(link_target=link_target), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                self._tree(root)
                target = self._target(root, target_relative)
                os.symlink(link_target, root / "usr/bin/python3")
                root_fd, kernel_fd, capture = self._capture(root, target)
                try:
                    self.assertEqual(capture.value, b"python-runtime\n")
                    self.assertTrue(capture.revalidate())
                finally:
                    capture.close()
                    os.close(kernel_fd)
                    os.close(root_fd)

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self._tree(root)
            target = self._target(root)
            os.symlink("../lib/python-link", root / "usr/bin/python3")
            os.symlink("/runtime/python-real", root / "usr/lib/python-link")
            root_fd, kernel_fd, capture = self._capture(root, target)
            try:
                self.assertEqual(capture.value, b"python-runtime\n")
                self.assertTrue(capture.revalidate())
            finally:
                capture.close()
                os.close(kernel_fd)
                os.close(root_fd)

    def test_context_manager_closes_all_capture_descriptors(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self._tree(root)
            target = self._target(root)
            os.symlink("/runtime/python-real", root / "usr/bin/python3")
            root_fd = self._open_root(root)
            kernel_fd = os.open(target, os.O_RDONLY | os.O_CLOEXEC)
            with MODULE._capture_python_interpreter(root_fd, ("usr", "bin", "python3"), kernel_fd,
                                                    self.uid, self.gid) as capture:
                descriptors = tuple(capture._fds)
                self.assertEqual(capture.value, b"python-runtime\n")
            for descriptor in descriptors:
                with self.assertRaises(OSError):
                    os.fstat(descriptor)
            os.close(kernel_fd)
            os.close(root_fd)

    def test_parent_after_directory_symlink_follows_kernel_path_semantics(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self._tree(root)
            target = self._target(root, "opt/deep/python", b"real-kernel-runtime")
            self._target(root, "links/python", b"lexical-decoy")
            (root / "opt/deep/leaf").mkdir()
            os.symlink("../opt/deep/leaf", root / "links/to-deep")
            os.symlink("../../links/to-deep/../python", root / "usr/bin/python3")
            self.assertTrue(os.path.samefile(root / "usr/bin/python3", target))
            root_fd, kernel_fd, capture = self._capture(root, target)
            try:
                self.assertEqual(capture.value, b"real-kernel-runtime")
                self.assertTrue(capture.revalidate())
            finally:
                capture.close()
                os.close(kernel_fd)
                os.close(root_fd)

    def test_rejects_owner_mode_hardlink_and_alias_chain_violations(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self._tree(root)
            target = self._target(root)
            os.symlink("/runtime/python-real", root / "usr/bin/python3")
            root_fd = self._open_root(root)
            kernel_fd = os.open(target, os.O_RDONLY | os.O_CLOEXEC)
            try:
                with self.assertRaises(RuntimeError):
                    MODULE._capture_python_interpreter(root_fd, ("usr", "bin", "python3"),
                                                       kernel_fd, self.uid + 1, self.gid)
            finally:
                os.close(kernel_fd)
                os.close(root_fd)

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self._tree(root)
            target = self._target(root, mode=0o644)
            os.symlink("/runtime/python-real", root / "usr/bin/python3")
            root_fd, kernel_fd = self._open_root(root), os.open(target, os.O_RDONLY | os.O_CLOEXEC)
            try:
                with self.assertRaises(RuntimeError):
                    MODULE._capture_python_interpreter(root_fd, ("usr", "bin", "python3"),
                                                       kernel_fd, self.uid, self.gid)
            finally:
                os.close(kernel_fd)
                os.close(root_fd)

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self._tree(root)
            target = self._target(root)
            os.link(target, root / "runtime/python-hardlink")
            os.symlink("/runtime/python-real", root / "usr/bin/python3")
            root_fd, kernel_fd = self._open_root(root), os.open(target, os.O_RDONLY | os.O_CLOEXEC)
            try:
                with self.assertRaises(RuntimeError):
                    MODULE._capture_python_interpreter(root_fd, ("usr", "bin", "python3"),
                                                       kernel_fd, self.uid, self.gid)
            finally:
                os.close(kernel_fd)
                os.close(root_fd)

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self._tree(root)
            target = self._target(root)
            os.chmod(root / "usr/lib", 0o775)
            os.symlink("../lib/python-real", root / "usr/bin/python3")
            root_fd, kernel_fd = self._open_root(root), os.open(target, os.O_RDONLY | os.O_CLOEXEC)
            try:
                with self.assertRaises(RuntimeError):
                    MODULE._capture_python_interpreter(root_fd, ("usr", "bin", "python3"),
                                                       kernel_fd, self.uid, self.gid)
            finally:
                os.close(kernel_fd)
                os.close(root_fd)

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self._tree(root)
            target = self._target(root)
            os.symlink("../lib/python3", root / "usr/bin/python3")
            os.symlink("../bin/python3", root / "usr/lib/python3")
            root_fd, kernel_fd = self._open_root(root), os.open(target, os.O_RDONLY | os.O_CLOEXEC)
            try:
                with self.assertRaises(RuntimeError):
                    MODULE._capture_python_interpreter(root_fd, ("usr", "bin", "python3"),
                                                       kernel_fd, self.uid, self.gid)
            finally:
                os.close(kernel_fd)
                os.close(root_fd)

    def test_revalidate_rejects_same_bytes_alias_swap_and_content_change(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self._tree(root)
            target = self._target(root)
            os.symlink("/runtime/python-real", root / "usr/bin/python3")
            root_fd, kernel_fd, capture = self._capture(root, target)
            try:
                os.unlink(root / "usr/bin/python3")
                os.symlink("/runtime/python-real", root / "usr/bin/python3")
                with self.assertRaises(RuntimeError):
                    capture.revalidate()
            finally:
                capture.close()
                os.close(kernel_fd)
                os.close(root_fd)

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self._tree(root)
            target = self._target(root, value=b"0123456789")
            os.symlink("/runtime/python-real", root / "usr/bin/python3")
            writer = os.open(target, os.O_RDWR | os.O_CLOEXEC)
            root_fd, kernel_fd, capture = self._capture(root, target)
            try:
                self.assertEqual(os.pwrite(writer, b"9876543210", 0), 10)
                os.fsync(writer)
                with self.assertRaises(RuntimeError):
                    capture.revalidate()
            finally:
                capture.close()
                os.close(writer)
                os.close(kernel_fd)
                os.close(root_fd)

    def test_rejects_wrong_kernel_reference_even_when_bytes_match(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self._tree(root)
            target = self._target(root)
            wrong = self._target(root, "runtime/python-other")
            os.symlink("/runtime/python-real", root / "usr/bin/python3")
            root_fd = self._open_root(root)
            kernel_fd = os.open(wrong, os.O_RDONLY | os.O_CLOEXEC)
            try:
                with self.assertRaises(RuntimeError):
                    MODULE._capture_python_interpreter(root_fd, ("usr", "bin", "python3"),
                                                       kernel_fd, self.uid, self.gid)
            finally:
                os.close(kernel_fd)
                os.close(root_fd)

    def test_rejects_directory_fifo_escape_and_excessive_link_hops(self):
        for shape in ("directory", "fifo", "escape", "many-links"):
            with self.subTest(shape=shape), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                self._tree(root)
                target = self._target(root)
                alias = root / "usr/bin/python3"
                if shape == "directory":
                    os.symlink("../..", alias)
                elif shape == "fifo":
                    os.mkfifo(root / "runtime/fifo")
                    os.symlink("/runtime/fifo", alias)
                elif shape == "escape":
                    os.symlink("../../../outside", alias)
                else:
                    for index in range(9):
                        os.symlink(f"link{index + 1}" if index < 8 else "python-real",
                                   root / "runtime" / f"link{index}")
                    os.symlink("/runtime/link0", alias)
                root_fd = self._open_root(root)
                kernel_fd = os.open(target, os.O_RDONLY | os.O_CLOEXEC)
                try:
                    with self.assertRaises(RuntimeError):
                        MODULE._capture_python_interpreter(root_fd, ("usr", "bin", "python3"),
                                                           kernel_fd, self.uid, self.gid)
                finally:
                    os.close(kernel_fd)
                    os.close(root_fd)


if __name__ == "__main__":
    unittest.main()
