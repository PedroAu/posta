#!/usr/bin/env python3
"""Issue a coordinator certificate from an existing offline CA.

This does not install keys, configure AWS, rotate a generation, or attest
fencing. Run on a trusted issuer host, never on the Posta application host.
"""
import argparse
import hashlib
import json
import os
import re
import select
import stat
import subprocess
import sys
import time
from pathlib import Path


def run(*arguments, passphrase=None):
    return subprocess.run(
        ["openssl", *arguments], check=True, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, input=None if passphrase is None else passphrase + b"\n", timeout=60,
    ).stdout


def regular(path, private=False):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or (private and (info.st_mode & 0o077 or info.st_uid != os.geteuid() or info.st_nlink != 1)):
        raise ValueError("CA file unavailable or permissions unsafe")


def read_passphrase(fd, timeout=10):
    """Bound the wait even when an inherited pipe stays open without a line."""
    deadline = time.monotonic() + timeout
    data = bytearray()
    try:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
                raise ValueError("passphrase unavailable")
            chunk = os.read(fd, 1)
            if not chunk or chunk == b"\n": break
            data.extend(chunk)
            if len(data) > 1025: raise ValueError("invalid passphrase")
        password = bytes(data).rstrip(b"\r")
        if len(password) > 1024 or b"\0" in password: raise ValueError("invalid passphrase")
        return password
    finally:
        data[:] = b"\0" * len(data)


def issue(ca_cert, ca_key, output, generation, days, pass_fd=None):
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", generation) or not 1 <= days <= 30:
        raise ValueError("invalid generation or validity")
    ca_cert, ca_key, output = Path(ca_cert), Path(ca_key), Path(output)
    regular(ca_cert)
    regular(ca_key, private=True)
    if pass_fd is not None and pass_fd < 3:
        raise ValueError("invalid passphrase descriptor")
    password = b""
    if pass_fd is not None:
        password = read_passphrase(pass_fd)
    cert_public = run("x509", "-in", str(ca_cert), "-pubkey", "-noout")
    key_public = run("pkey", "-in", str(ca_key), "-passin", "stdin", "-pubout", passphrase=password)
    if cert_public != key_public:
        raise ValueError("CA certificate and private key differ")
    details = run("x509", "-in", str(ca_cert), "-noout", "-text")
    if b"CA:TRUE" not in details or b"Certificate Sign" not in details:
        raise ValueError("CA certificate is not permitted to sign")
    run("x509", "-in", str(ca_cert), "-noout", "-checkend", str((days + 1) * 86400))
    # Never reuse an existing output directory or overwrite existing keys.
    output.mkdir(mode=0o700)
    key = output / "client.key"
    csr = output / "client.csr"
    cert = output / "client.crt"
    ext = output / "extensions.cnf"
    ext.write_text("basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n", encoding="ascii")
    os.chmod(ext, 0o600)
    run("req", "-new", "-newkey", "rsa:3072", "-nodes", "-subj", f"/CN=posta-{generation}", "-keyout", str(key), "-out", str(csr))
    os.chmod(key, 0o600)
    run("x509", "-req", "-in", str(csr), "-CA", str(ca_cert), "-CAkey", str(ca_key), "-passin", "stdin", "-set_serial", "0x" + os.urandom(16).hex(), "-days", str(days), "-sha256", "-extfile", str(ext), "-out", str(cert), passphrase=password)
    run("verify", "-purpose", "sslclient", "-CAfile", str(ca_cert), str(cert))
    der = run("x509", "-in", str(cert), "-outform", "DER")
    csr.unlink()
    ext.unlink()
    return {"generation": generation, "certificateSha256": hashlib.sha256(der).hexdigest(), "validityDays": days}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ca-cert", required=True)
    parser.add_argument("--ca-key", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--generation", required=True)
    parser.add_argument("--days", type=int, default=30)
    parser.add_argument("--ca-passphrase-fd", type=int)
    args = parser.parse_args()
    os.umask(0o077)
    try:
        result = issue(args.ca_cert, args.ca_key, args.output_dir, args.generation, args.days, args.ca_passphrase_fd)
    except (OSError, ValueError, subprocess.SubprocessError):
        print("Certificate issuance failed; inspect the private output directory before retrying.", file=sys.stderr)
        return 1
    print(json.dumps(result, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(main())
