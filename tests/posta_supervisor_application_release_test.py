import unittest
from unittest.mock import patch
from tests import posta_supervisor_release_v2_test as base
RELEASE = base.RELEASE


class ApplicationReleaseProcessTest(unittest.TestCase):
    def fixture(self):
        return base.ReleaseVerifierTest().main_process_fixture()

    def configure(self, source, mocks):
        verifier = RELEASE.ApplicationReleaseVerifier.__new__(RELEASE.ApplicationReleaseVerifier)
        verifier.__dict__ = source.__dict__
        command = mocks['_proc_cmdline'].return_value
        mocks['_proc_cmdline'].return_value = command[:4] + [
            '--allow-fs-read=/proc/self/fd/20', '--allow-fs-read=/proc/self/fd/22'] + command[-4:]
        return verifier

    def test_application_requires_socket_exact_argv_and_final_identity(self):
        with self.fixture() as (source, mocks, _expected):
            verifier = self.configure(source, mocks)
            self.assertTrue(verifier.verify_application_process(43))
            mocks['_socket_fd'].assert_called_once_with(43, 7)
            self.assertEqual(mocks['_refresh_release'].call_count, 2)
            self.assertEqual(mocks['_proc_stat'].call_count, 2)

    def test_each_artifact_replacement_rejected(self):
        for bad_fd in (19, 20, 21, 22):
            with self.subTest(fd=bad_fd), self.fixture() as (source, mocks, _expected):
                verifier = self.configure(source, mocks)
                original = mocks['_hashed_fd'].side_effect
                def changed(*args, **kwargs):
                    identity, raw = original(*args, **kwargs)
                    if args[1] == bad_fd:
                        identity = (identity[0], identity[1] + 1, *identity[2:])
                    return identity, raw
                mocks['_hashed_fd'].side_effect = changed
                with self.assertRaises(RuntimeError):
                    verifier.verify_application_process(43)

    def test_wrong_uid_missing_socket_extra_privilege_and_pid_reuse_rejected(self):
        for case in ('uid', 'socket', 'argv', 'pid', 'selection'):
            with self.subTest(case=case), self.fixture() as (source, mocks, _expected):
                verifier = self.configure(source, mocks)
                if case == 'uid':
                    mocks['_proc_status_ids'].return_value = (0, 0)
                elif case == 'socket':
                    mocks['_socket_fd'].side_effect = RuntimeError('missing')
                elif case == 'argv':
                    mocks['_proc_cmdline'].return_value += ['--allow-fs-read=*']
                elif case == 'pid':
                    mocks['_proc_stat'].side_effect = [(42, 9), (42, 10)]
                else:
                    mocks['_refresh_release'].side_effect = [None, RuntimeError('selection drift')]
                with self.assertRaises(RuntimeError):
                    verifier.verify_application_process(43)

    def test_starting_uses_pinned_python_and_never_skips_final_scan(self):
        with self.fixture() as (source, mocks, _expected):
            verifier = self.configure(source, mocks)
            with patch.object(verifier, '_verify_python_process') as verify:
                self.assertTrue(verifier.verify_application_process(43, starting=True))
                verify.assert_called_once_with(43)
                mocks['_hashed_fd'].assert_not_called()
                self.assertEqual(mocks['_refresh_release'].call_count, 2)


if __name__ == '__main__':
    unittest.main()
