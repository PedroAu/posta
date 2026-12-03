#!/usr/bin/env python3
"""Small Linux-only proof of the production dispatcher child boundary.

The fixture uses the real Python write-ahead dispatcher and transport bundle,
real localhost mTLS, and the V2 runtime with a synthetic DynamoDB CAS client.
It intentionally proves only happy dispatch and the post-CAS lost-response /
cold-restart fence.  It is not an AWS test.
"""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time


ROOT = Path(__file__).resolve().parents[2]
DISPATCHER = ROOT / "scripts" / "posta-authority-v2-dispatch-openat.py"
SERVER = ROOT / "tests/linux/operational-v2-dispatch-server-fixture.mjs"
EXECUTOR = ROOT / "tests/helpers/operational-v2-executor-dispatch-fixture.mjs"
UID = 1000
GID = 1000


def unavailable(message):
    raise RuntimeError(message)


def drop_to_fixture_user():
    os.setgroups([])
    os.setgid(GID)
    os.setuid(UID)


def dispatch_mode():
    spec = importlib.util.spec_from_file_location("posta_dispatch_runner", DISPATCHER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    paths = {
        "LEDGER_PATH": os.environ["POSTA_LEDGER_PATH"],
        "CREDENTIAL_DIRECTORY": os.environ["POSTA_CREDENTIAL_DIR"],
        "ANCHOR_PATH": os.environ["POSTA_ANCHOR"],
        "LEDGER_KEY_PATH": os.environ["POSTA_LEDGER_KEY"],
        "NODE_PATH": os.environ["POSTA_NODE_PATH"],
        "RUNTIME_TRUST_PATH": os.environ["POSTA_RUNTIME_TRUST_PATH"],
        "TRANSPORT_PATH": os.environ["POSTA_TRANSPORT_BUNDLE"],
        "TRANSPORT_CONFIG_PATH": os.environ["POSTA_TRANSPORT_CONFIG"],
        "TRANSPORT_KEY_PATH": os.environ["POSTA_CLIENT_KEY"],
        "TRANSPORT_CERT_PATH": os.environ["POSTA_CLIENT_CERT"],
        "TRANSPORT_CA_PATH": os.environ["POSTA_SERVER_CA"],
    }
    for name, value in paths.items():
        setattr(module, name, Path(value))
    os.environ.pop("POSTA_TEST_SLICE", None)
    drop_to_fixture_user()
    if not Path(paths["LEDGER_PATH"]).exists():
        module.DurableDispatchLedger.provision(
            paths["LEDGER_PATH"],
            module._anchor(module._strict_json(Path(paths["ANCHOR_PATH"]).read_bytes())),
            module._read_file(Path(paths["LEDGER_KEY_PATH"]), maximum=32, credential=True),
        ).close()
    sys.argv[:] = [str(DISPATCHER)]
    try:
        module.main()
    except BaseException as error:
        print(f"dispatch failure: {type(error).__name__}: {error}", file=sys.stderr)
        raise SystemExit(70)


def run(command, **kwargs):
    return subprocess.run(command, check=True, text=True, **kwargs)


def make_certs(directory):
    ca_key = directory / "ca.key"
    ca_cert = directory / "ca.crt"
    server_key = directory / "server.key"
    server_csr = directory / "server.csr"
    server_cert = directory / "server.crt"
    client_key = directory / "client.key"
    client_csr = directory / "client.csr"
    client_cert = directory / "client.crt"
    server_ext = directory / "server.ext"
    client_ext = directory / "client.ext"
    server_ext.write_text("subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\n")
    client_ext.write_text("extendedKeyUsage=clientAuth\n")
    run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(ca_key), "-out", str(ca_cert), "-days", "1", "-subj", "/CN=posta-v2-dispatch-ca"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    run(["openssl", "req", "-newkey", "rsa:2048", "-nodes", "-keyout", str(server_key), "-out", str(server_csr), "-subj", "/CN=localhost"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    run(["openssl", "x509", "-req", "-in", str(server_csr), "-CA", str(ca_cert), "-CAkey", str(ca_key), "-CAcreateserial", "-out", str(server_cert), "-days", "1", "-sha256", "-extfile", str(server_ext)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    run(["openssl", "req", "-newkey", "rsa:2048", "-nodes", "-keyout", str(client_key), "-out", str(client_csr), "-subj", "/CN=posta-v2-dispatch-client"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    run(["openssl", "x509", "-req", "-in", str(client_csr), "-CA", str(ca_cert), "-CAkey", str(ca_key), "-CAcreateserial", "-out", str(client_cert), "-days", "1", "-sha256", "-extfile", str(client_ext)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return ca_cert, server_key, server_cert, client_key, client_cert


def main():
    if sys.platform != "linux":
        print("SKIP: Linux required")
        return 0
    if os.geteuid() != 0:
        unavailable("run this fixture as root inside the disposable container")
    node22 = Path(os.environ["POSTA_NODE22"])
    bundle = Path(os.environ["POSTA_BUNDLE"])
    if not node22.is_file() or not bundle.is_file():
        unavailable("Node22 and the bundled transport are required")
    with tempfile.TemporaryDirectory(prefix="posta-v2-dispatch-") as temporary:
        root = Path(temporary)
        os.chown(root, UID, GID)
        os.chmod(root, 0o755)
        credentials = root / "credentials"
        ledger_dir = root / "ledger"
        release_bin = root / "release/bin"
        release_app = root / "release/app"
        certs = root / "certs"
        for path in (credentials, ledger_dir, release_bin, release_app, certs):
            path.mkdir(parents=True)
        os.chmod(credentials, 0o700)
        os.chmod(ledger_dir, 0o700)
        os.chown(credentials, UID, GID)
        os.chown(ledger_dir, UID, GID)
        ca_cert, server_key, server_cert, client_key, client_cert = make_certs(certs)
        for path in (ca_cert, server_key, server_cert, client_key, client_cert):
            os.chown(path, UID, GID)
            os.chmod(path, 0o400)
        node_path = release_bin / "node"
        bundle_path = release_app / "transport.mjs"
        shutil.copyfile(node22, node_path)
        shutil.copyfile(bundle, bundle_path)
        for path, mode in ((node_path, 0o555), (bundle_path, 0o444)):
            os.chown(path, 0, 0)
            os.chmod(path, mode)
        trust_path = release_bin / "runtime-trust.json"
        trust_path.write_text(json.dumps({"version": 1, "protocol": "POSTA_INTAKE_NODE22_RUNTIME_TRUST_V1",
                                         "major": 22, "sha256": [hashlib.sha256(node_path.read_bytes()).hexdigest()]},
                                        sort_keys=True, separators=(",", ":")) + "\n")
        trust_path.chmod(0o444)
        paths = {
            "POSTA_RUNTIME_TRUST_PATH": str(trust_path),
            "POSTA_CREDENTIAL_DIR": str(credentials),
            "POSTA_LEDGER_PATH": str(ledger_dir / "dispatch-ledger.json"),
            "POSTA_ANCHOR": str(credentials / "posta-authority-v2-dispatch-anchor"),
            "POSTA_LEDGER_KEY": str(credentials / "posta-authority-v2-dispatch-ledger-key"),
            "POSTA_TRANSPORT_CONFIG": str(credentials / "posta-authority-v2-transport-config"),
            "POSTA_CLIENT_KEY": str(client_key),
            "POSTA_CLIENT_CERT": str(client_cert),
            "POSTA_SERVER_CA": str(ca_cert),
            "POSTA_NODE_PATH": str(node_path),
            "POSTA_TRANSPORT_BUNDLE": str(bundle_path),
            "POSTA_READY": str(credentials / "ready.json"),
            "POSTA_SERVER_STATE": str(credentials / "server-state.json"),
        }
        server_env = os.environ.copy()
        server_env.update(paths)
        server_env["POSTA_SERVER_KEY"] = str(server_key)
        server_env["POSTA_SERVER_CERT"] = str(server_cert)
        server_env["POSTA_DROP_REQUEST_ID"] = "99999999-9999-4999-8999-999999999999"
        server = subprocess.Popen(
            [str(node22), str(SERVER)],
            cwd=ROOT,
            env=server_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            preexec_fn=drop_to_fixture_user,
        )
        try:
            deadline = time.monotonic() + 20
            while not Path(paths["POSTA_READY"]).exists():
                if server.poll() is not None:
                    stderr = server.stderr.read()
                    unavailable(f"server exited before ready: {stderr}")
                if time.monotonic() >= deadline:
                    unavailable("server fixture readiness timeout")
                time.sleep(0.05)
            ready = json.loads(Path(paths["POSTA_READY"]).read_text())
            request = ready["request"]
            dispatch_env = os.environ.copy()
            dispatch_env.update(paths)
            dispatch_env["NODE_ENV"] = "production"
            dispatch_env["POSTA_PROCESS_ROLE"] = "authority-v2-dispatch"
            dispatch_env.pop("POSTA_TEST_SLICE", None)
            dispatch_env.pop("AWS_LAMBDA_FUNCTION_NAME", None)
            dispatch_env.pop("NODE_OPTIONS", None)
            dispatch_env.pop("NODE_PATH", None)

            def dispatch(method, value):
                body = json.dumps(value, ensure_ascii=True, separators=(",", ":"))
                frame = json.dumps({"protocol": "POSTA_AUTHORITY_V2_DISPATCH_FRAME_V1", "method": method, "body": body}, separators=(",", ":")) + "\n"
                return subprocess.run([sys.executable, str(__file__), "--dispatch"], input=frame, text=True, capture_output=True, env=dispatch_env, timeout=40)

            reserve = dispatch("reserve", request)
            if reserve.returncode != 0:
                evidence = Path(paths["POSTA_SERVER_STATE"]).read_text() if Path(paths["POSTA_SERVER_STATE"]).exists() else "no-server-state"
                server_error = server.stderr.read() if server.poll() is not None else "server-alive"
                unavailable(f"happy reserve failed: {reserve.returncode}: stdout={reserve.stdout!r} stderr={reserve.stderr!r} state={evidence} server={server_error}")
            if json.loads(reserve.stdout)["result"]["remoteState"] != "UNCERTAIN":
                unavailable("happy reserve did not return RESPONSE_RECEIVED/UNCERTAIN")
            observe = json.loads(json.dumps(request))
            observe["requestId"] = "22222222-2222-4222-8222-222222222222"
            observed = dispatch("observe", observe)
            if observed.returncode != 0 or json.loads(observed.stdout)["result"]["remoteState"] != "PREPARED":
                unavailable(f"happy observe failed: {observed.returncode}: {observed.stderr}")
            confirm = json.loads(json.dumps(request))
            confirm["requestId"] = "33333333-3333-4333-8333-333333333333"
            confirm["payload"] = {**confirm["payload"], "position": "1", "nextCommitment": "5" * 64}
            confirmed = dispatch("confirm", confirm)
            if confirmed.returncode != 0 or json.loads(confirmed.stdout)["result"]["remoteState"] != "UNCERTAIN":
                unavailable(f"happy confirm failed: {confirmed.returncode}: {confirmed.stderr}")
            final_observe = json.loads(json.dumps(confirm))
            final_observe["requestId"] = "44444444-4444-4444-8444-444444444444"
            completed = dispatch("observe", final_observe)
            if completed.returncode != 0 or json.loads(completed.stdout)["result"]["remoteState"] != "CONFIRMED":
                unavailable(f"happy final observe failed: {completed.returncode}: {completed.stderr}")
            dispatch_env["POSTA_PYTHON"] = sys.executable
            dispatch_env["POSTA_DISPATCH_RUNNER"] = str(Path(__file__).resolve())
            dispatch_env["POSTA_DROP_REQUEST_ID"] = server_env["POSTA_DROP_REQUEST_ID"]
            dispatch_env["POSTA_EXECUTOR_GENESIS"] = json.dumps({
                "position": "1",
                "version": str(int(request["payload"]["expectedVersion"]) + 2),
                "commitment": "5" * 64,
            }, separators=(",", ":"))
            executor = subprocess.run(
                [str(node22), str(EXECUTOR)],
                cwd=ROOT,
                env=dispatch_env,
                text=True,
                capture_output=True,
                timeout=90,
            )
            if executor.returncode != 0:
                unavailable(
                    f"executor dispatch failed: {executor.returncode}: "
                    f"stdout={executor.stdout!r} stderr={executor.stderr!r}"
                )
            evidence = json.loads(executor.stdout)
            if (
                evidence.get("resourceKind") != "main"
                or evidence.get("databaseReopens") != 2
                or evidence.get("suppressedContacts") != 2
                or evidence.get("replayReceipts") != 2
                or evidence.get("staleCopyRejectedBeforeMutation") is not True
                or evidence.get("localCommittedBeforeConfirm") is not True
                or evidence.get("postCasLostConfirmDispatches") != 1
                or evidence.get("preDispatchSkippedConfirms") != 1
                or evidence.get("recoveryConfirmDispatches") != 1
                or evidence.get("reconciled") is not True
                or evidence.get("calls") != [
                    "reserve", "observe", "confirm", "observe",
                    "reserve", "observe", "observe", "confirm", "observe",
                    "reserve",
                ]
            ):
                unavailable(f"executor evidence mismatch: {evidence}")
            state = json.loads(Path(paths["POSTA_SERVER_STATE"]).read_text())
            if (
                state["requests"] != 14
                or state["state"] != "CONFIRMED"
                or state["ledger"] != "CONFIRMED"
                or state["version"] != str(int(request["payload"]["expectedVersion"]) + 6)
                or state["position"] != "3"
            ):
                unavailable(f"unexpected executor CAS evidence: {state}")
            print("PASS: mTLS dispatcher completed reserve-observe-confirm-observe over V2 CAS")
            print("PASS: executor committed locally before confirm and lost the post-CAS response")
            print("PASS: main database reopened twice; two suppressions and replay receipts persisted")
            print("PASS: consistent old main copy rejected before local mutation against advanced CAS head")
            print("PASS: reconcileCommitted observed CONFIRMED without redispatching confirm")
            print("PASS: pre-dispatch confirm loss recovered with exactly one confirm dispatch")
            print("PASS: nonroot uid=1000, fixed FDs 23..28, network isolated by caller")
            return 0
        finally:
            server.send_signal(signal.SIGTERM)
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()


if __name__ == "__main__":
    if len(sys.argv) == 2 and sys.argv[1] == "--dispatch":
        dispatch_mode()
    else:
        try:
            raise SystemExit(main())
        except Exception as error:
            print(f"FAIL: {error}", file=sys.stderr)
            raise SystemExit(70)
