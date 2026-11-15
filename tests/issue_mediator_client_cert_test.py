import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "issue-mediator-client-cert.py"


class ClientCertificateTests(unittest.TestCase):
    def test_issue_with_encrypted_ca_and_refuse_overwrite(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            ca_key, ca_cert, encrypted = root / "ca.key", root / "ca.crt", root / "ca-encrypted.key"
            subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(ca_key), "-out", str(ca_cert), "-days", "365", "-subj", "/CN=fixture", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            subprocess.run(["openssl", "pkey", "-in", str(ca_key), "-aes256", "-passout", "pass:fixture", "-out", str(encrypted)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            os.chmod(encrypted, 0o600)
            output = root / "issued"
            command = [sys.executable, str(SCRIPT), "--ca-cert", str(ca_cert), "--ca-key", str(encrypted), "--output-dir", str(output), "--generation", "gen-01", "--days", "7"]
            read_fd, write_fd = os.pipe()
            try:
                os.write(write_fd, b"fixture\n")
                os.close(write_fd)
                result = subprocess.run([*command, "--ca-passphrase-fd", str(read_fd)], check=True, capture_output=True, pass_fds=(read_fd,))
            finally:
                os.close(read_fd)
            metadata = json.loads(result.stdout)
            der = subprocess.run(["openssl", "x509", "-in", str(output / "client.crt"), "-outform", "DER"], check=True, capture_output=True).stdout
            self.assertEqual(metadata["certificateSha256"], hashlib.sha256(der).hexdigest())
            self.assertEqual(stat.S_IMODE((output / "client.key").stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(output.stat().st_mode), 0o700)
            self.assertEqual({path.name for path in output.iterdir()}, {"client.crt", "client.key"})
            # A forgotten writer keeps the inherited pipe open. The actual
            # issuer must time out and must not create the output directory.
            waiting = root / 'waiting'
            waiting_command = [sys.executable, str(SCRIPT), '--ca-cert', str(ca_cert), '--ca-key', str(encrypted), '--output-dir', str(waiting), '--generation', 'gen-03', '--days', '7']
            read_fd, write_fd = os.pipe()
            try:
                process = subprocess.Popen([*waiting_command, '--ca-passphrase-fd', str(read_fd)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, pass_fds=(read_fd,))
                try: stdout, _stderr = process.communicate(timeout=14)
                except subprocess.TimeoutExpired:
                    process.kill(); process.communicate()
                    self.fail('issuer blocked on open passphrase pipe')
                self.assertNotEqual(process.returncode, 0)
                self.assertEqual(stdout, b'')
                self.assertFalse(waiting.exists())
            finally:
                os.close(read_fd); os.close(write_fd)

            for label, value in [('large', b'x' * 1025 + b'\n'), ('nul', b'bad\0secret\n')]:
                read_fd, write_fd = os.pipe()
                invalid_output = root / f'invalid-{label}'
                try:
                    os.write(write_fd, value); os.close(write_fd); write_fd = -1
                    rejected = subprocess.run([sys.executable, str(SCRIPT), '--ca-cert', str(ca_cert), '--ca-key', str(encrypted), '--output-dir', str(invalid_output), '--generation', 'gen-05', '--ca-passphrase-fd', str(read_fd)], capture_output=True, pass_fds=(read_fd,), timeout=5)
                    self.assertNotEqual(rejected.returncode, 0); self.assertFalse(invalid_output.exists())
                finally:
                    os.close(read_fd)
                    if write_fd >= 0: os.close(write_fd)

            hardlink = root / 'linked-ca.key'; os.link(encrypted, hardlink)
            try:
                hardlink_output = root / 'hardlink-output'
                denied_link = subprocess.run([sys.executable, str(SCRIPT), '--ca-cert', str(ca_cert), '--ca-key', str(hardlink), '--output-dir', str(hardlink_output), '--generation', 'gen-04'], capture_output=True, timeout=5)
                self.assertNotEqual(denied_link.returncode, 0); self.assertFalse(hardlink_output.exists())
            finally: hardlink.unlink()
            os.chmod(ca_key, 0o600)
            again = subprocess.run([sys.executable, str(SCRIPT), "--ca-cert", str(ca_cert), "--ca-key", str(ca_key), "--output-dir", str(output), "--generation", "gen-01", "--days", "7"], capture_output=True)
            self.assertNotEqual(again.returncode, 0)
            after = subprocess.run(["openssl", "x509", "-in", str(output / "client.crt"), "-outform", "DER"], check=True, capture_output=True).stdout
            self.assertEqual(hashlib.sha256(after).hexdigest(), metadata["certificateSha256"])
            os.chmod(ca_key, 0o644)
            insecure_output = root / "insecure"
            denied = subprocess.run([sys.executable, str(SCRIPT), "--ca-cert", str(ca_cert), "--ca-key", str(ca_key), "--output-dir", str(insecure_output), "--generation", "gen-02"], capture_output=True)
            self.assertNotEqual(denied.returncode, 0)
            self.assertFalse(insecure_output.exists())


if __name__ == "__main__":
    unittest.main()
