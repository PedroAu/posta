"""Two real Unix peers consult one receipt-fixture election service."""

from contextlib import contextmanager, ExitStack
import importlib.util
import json
import os
from pathlib import Path
import secrets
import select
import socket
import subprocess
import sys
import unittest


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "scripts" / "posta-receipt-binding-authority-fixture.py"
PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_BINDING_ELECTION_V1"
SCOPE = {"installationId": "fixture-installation", "storeId": "main",
         "generationId": "fixture-generation", "epochId": "fixture-epoch"}
WINNER = {"bindingSha256": "a" * 64, "e2MaterialsSha256": "b" * 64,
          "handoverSha256": "c" * 64, "mainDev": "1", "mainIno": "9"}
CONTENDER = {**WINNER, "bindingSha256": "d" * 64, "mainIno": "10"}

NODE_ELECTOR = r"""
import {readSync,writeSync} from 'node:fs';
import {createInterface} from 'node:readline';
const fd=Number(process.argv[1]);
for await(const wire of createInterface({input:process.stdin})){
  const request=Buffer.from(wire+'\n');
  const response=Buffer.alloc(4097);
  if(writeSync(fd,request)!==request.length)throw new Error('short request');
  const size=readSync(fd,response);
  process.stdout.write(size?response.subarray(0,size):'<closed>\n');
}
"""

PYTHON_OBSERVER = r"""
import json, os, socket, struct, sys
CREDENTIAL=struct.Struct("3i")
with socket.socket(fileno=int(sys.argv[1])) as connection:
    for line in sys.stdin:
        control=json.loads(line)
        connection.sendall(control["wire"].encode("ascii"))
        frame, ancillary, flags, _=connection.recvmsg(
            4097,socket.CMSG_SPACE(CREDENTIAL.size),socket.MSG_CMSG_CLOEXEC
        )
        if not frame:
            print("<closed>",flush=True)
            continue
        expect=(socket.SOL_SOCKET,socket.SCM_CREDENTIALS,
                CREDENTIAL.pack(control["authorityPid"],os.getuid(),os.getgid()))
        if flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC) or ancillary!=[expect]:
            raise RuntimeError("unexpected response credential")
        print(frame.decode("ascii"),end="",flush=True)
"""


def wire(value):
    return json.dumps(value, separators=(",", ":"), sort_keys=True) + "\n"


def request(op, **fields):
    return {"protocol": PROTOCOL, "op": op, "challenge": secrets.token_hex(16),
            "scope": SCOPE, **fields}


def stop(process):
    if process.poll() is None:
        process.kill()
    process.wait(timeout=5)


@contextmanager
def harness(*, dead_observer_at_start=False, **environment):
    with ExitStack() as owned:
        elect_server, elect_client = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        observe_server, observe_client = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        for connection in (elect_server, elect_client, observe_server, observe_client):
            owned.enter_context(connection)
        for receiver in (elect_server, observe_server, observe_client):
            receiver.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        elector = owned.enter_context(subprocess.Popen(
            ["node", "--input-type=module", "-e", NODE_ELECTOR, str(elect_client.fileno())],
            pass_fds=(elect_client.fileno(),), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            text=True,
        ))
        owned.callback(stop, elector)
        observer = owned.enter_context(subprocess.Popen(
            [sys.executable, "-c", PYTHON_OBSERVER, str(observe_client.fileno())],
            pass_fds=(observe_client.fileno(),), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            text=True,
        ))
        owned.callback(stop, observer)
        if dead_observer_at_start:
            with os.fdopen(os.pidfd_open(observer.pid), "rb", buffering=0) as observer_pidfd:
                observer.kill()
                if not select.select([observer_pidfd], [], [], 5)[0]:
                    raise AssertionError("observer did not exit within 5 seconds")
                exited = os.waitid(os.P_PID, observer.pid, os.WEXITED | os.WNOWAIT | os.WNOHANG)
                if exited is None or exited.si_pid != observer.pid:
                    raise AssertionError("observer was not retained as an exited child")
        ready_read, ready_write = os.pipe()
        ready = owned.enter_context(os.fdopen(ready_read, "rb", buffering=0))
        ready_sender = owned.enter_context(os.fdopen(ready_write, "wb", buffering=0))
        authority = owned.enter_context(subprocess.Popen(
            [sys.executable, str(SOURCE), "--elect-fd", str(elect_server.fileno()),
             "--ready-fd", str(ready_sender.fileno()),
             "--observe-fd", str(observe_server.fileno()), "--elect-pid", str(elector.pid),
             "--observe-pid", str(observer.pid),
             *[option for pair in SCOPE.items() for option in (f"--{pair[0]}", pair[1])]],
            env={**os.environ, "NODE_ENV": "test", "POSTA_TEST_SLICE": "1", **environment},
            pass_fds=(elect_server.fileno(), observe_server.fileno(), ready_sender.fileno()),
        ))
        owned.callback(stop, authority)
        elect_server.close()
        observe_server.close()
        ready_sender.close()
        if not select.select([ready], [], [], 5)[0]:
            raise AssertionError("authority did not initialize within 5 seconds")
        expected_ready = b"" if dead_observer_at_start or environment.get("NODE_ENV") == "production" else b"1"
        if ready.read() != expected_ready:
            raise AssertionError("unexpected authority readiness")
        yield authority, elector, observer, observe_client


def exchange(authority, peer, value, observer=False):
    raw = wire(value)
    peer.stdin.write(wire({"authorityPid": authority.pid, "wire": raw}) if observer else raw)
    peer.stdin.flush()
    if not select.select([peer.stdout], [], [], 5)[0]:
        raise AssertionError("peer did not report within 5 seconds")
    answer = peer.stdout.readline().strip()
    return None if answer == "<closed>" else json.loads(answer)


@unittest.skipUnless(sys.platform == "linux", "Linux Unix credentials and pidfds")
class ReceiptBindingAuthorityFixtureTest(unittest.TestCase):
    def test_node_cas_and_python_observe_use_the_same_immutable_winner(self):
        with harness() as (authority, elector, observer, _):
            def observe():
                ask = request("observeBinding")
                result = exchange(authority, observer, ask, observer=True)
                self.assertEqual({field: result[field] for field in ask}, ask)
                return result

            self.assertEqual(observe()["state"], "ABSENT")
            self.assertEqual(exchange(authority, elector, request("electBinding", binding=WINNER))["winner"], WINNER)
            self.assertEqual(observe()["winner"], WINNER)
            duplicate = exchange(authority, elector, request("electBinding", binding=WINNER))
            self.assertEqual((duplicate["state"], duplicate["winner"]), ("ELECTED", WINNER))
            conflict = exchange(authority, elector, request("electBinding", binding=CONTENDER))
            self.assertEqual((conflict["state"], conflict["winner"]), ("CONFLICT", WINNER))
            self.assertEqual(observe()["winner"], WINNER)

    def test_observer_cannot_elect_or_propose_a_winner(self):
        for op in ("electBinding", "observeBinding"):
            with self.subTest(op=op), harness() as (authority, _, observer, _):
                self.assertIsNone(exchange(authority, observer, request(op, binding=WINNER), observer=True))
                self.assertEqual(authority.wait(timeout=5), 1)

    def test_operation_enabled_authority_denies_the_observer_role(self):
        spec = importlib.util.spec_from_file_location("receipt_binding_authority_fixture_tested", SOURCE)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        profile = {
            "instance": "d" * 64, "scope": SCOPE, "binding": WINNER, "profileSha256": "e" * 64,
            "predecessor": {"position": "0", "version": "42", "commitment": "f" * 64, "snapshot": "1" * 64},
            "seed": {"operationId": "11111111-2222-4333-8444-555555555555", "authorityId": "2" * 64,
                     "action": "review", "requestDigest": "3" * 64},
        }
        authority = module.BindingAuthority(SCOPE, profile)
        self.assertEqual(authority.reply(request("electBinding", binding=WINNER), True)["winner"], WINNER)

        def operation(op, **fields):
            return request(op, protocol=module.OPERATION_PROTOCOL, **profile, **fields)

        self.assertEqual(authority.reply(operation("reserveOperation"), True)["state"], "PREPARED")
        successor = {"position": "1", "version": "44", "commitment": "a" * 64, "snapshot": "b" * 64}
        for frame in (operation("observeOperation"), operation("reserveOperation"),
                      operation("confirmOperation", successor=successor)):
            with self.assertRaisesRegex(RuntimeError, "receipt binding authority fixture unavailable"):
                authority.reply(frame, False)

        self.assertEqual(authority.reply(request("observeBinding"), False)["winner"], WINNER)
        self.assertEqual(authority.reply(operation("observeOperation"), True)["state"], "PREPARED")
    def test_compound_requires_election_then_finalized_attestation(self):
        spec = importlib.util.spec_from_file_location("receipt_binding_authority_fixture_compound", SOURCE)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        profile = {
            "instance": "d" * 64, "scope": SCOPE, "binding": WINNER, "profileSha256": "e" * 64,
            "predecessor": {"position": "0", "version": "42", "commitment": "f" * 64, "snapshot": "1" * 64},
            "seed": {"operationId": "11111111-2222-4333-8444-555555555555", "authorityId": "2" * 64,
                     "action": "review", "requestDigest": "3" * 64},
        }
        expected = {key: profile[key] for key in module.ATTESTATION_FIELDS}

        def attestation(op, challenge=None, **overrides):
            return request(op, **{"protocol": module.ATTESTATION_PROTOCOL, **expected,
                "intentSha256": "4" * 64, **overrides,
                **({"challenge": challenge} if challenge is not None else {})})

        def operation(op, **fields):
            return request(op, **{"protocol": module.OPERATION_PROTOCOL, **profile, **fields})

        def reject(authority, frame, elector=False):
            with self.assertRaisesRegex(RuntimeError, "receipt binding authority fixture unavailable"):
                authority.reply(frame, elector)

        authority = module.BindingAuthority(SCOPE, profile, operation_attestation=True)
        reject(authority, operation("reserveOperation"), True)
        reject(authority, attestation("stageActivation"))
        reject(authority, attestation("finalizeActivation", witness="9" * 64))
        self.assertEqual(authority.reply(request("electBinding", binding=WINNER), True)["winner"], WINNER)
        reject(authority, operation("reserveOperation"), True)
        reject(authority, attestation("stageActivation"), True)
        reject(authority, attestation("stageActivation", binding=CONTENDER))
        reject(authority, attestation("stageActivation", predecessor={**profile["predecessor"], "position": "1"}))
        staged = authority.reply(attestation("stageActivation"), False)
        self.assertEqual(staged["state"], "STAGED")
        self.assertRegex(staged["witness"], r"^[a-f0-9]{64}$")
        self.assertEqual(authority.operation.state, "ABSENT")
        reject(authority, operation("reserveOperation"), True)
        reject(authority, attestation("finalizeActivation", witness="9" * 64))
        reject(authority, attestation("finalizeActivation", witness=staged["witness"], intentSha256="7" * 64))
        reject(authority, attestation("finalizeActivation", staged["challenge"], witness=staged["witness"]))
        reject(authority, attestation("finalizeActivation", witness=staged["witness"]), True)
        finalized = authority.reply(attestation("finalizeActivation", witness=staged["witness"]), False)
        self.assertEqual(finalized["state"], "FINALIZED")
        reject(authority, attestation("finalizeActivation", witness=staged["witness"]))
        reject(authority, operation("reserveOperation"))
        reject(authority, operation("reserveOperation", seed={**profile["seed"], "requestDigest": "8" * 64}), True)
        self.assertEqual(authority.reply(operation("observeOperation"), False)["state"], "ABSENT")
        self.assertEqual(authority.reply(operation("reserveOperation"), True)["state"], "PREPARED")
        self.assertEqual(authority.reply(operation("observeOperation"), False)["state"], "PREPARED")
        successor = {"position": "1", "version": "44", "commitment": "a" * 64, "snapshot": "b" * 64}
        reject(authority, operation("confirmOperation", successor=successor), True)
        reject(authority, operation("confirmOperation", successor=successor))

    def test_write_mode_confirms_exact_proof_for_credentialed_observer_only(self):
        spec = importlib.util.spec_from_file_location("receipt_binding_authority_fixture_write", SOURCE)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        profile = {
            "instance": "d" * 64, "scope": SCOPE, "binding": WINNER, "profileSha256": "e" * 64,
            "predecessor": {"position": "0", "version": "42", "commitment": "f" * 64, "snapshot": "1" * 64},
            "seed": {"operationId": "11111111-2222-4333-8444-555555555555", "authorityId": "2" * 64,
                     "action": "review", "requestDigest": "3" * 64},
        }
        evidence = {key: profile[key] for key in module.ATTESTATION_FIELDS}
        evidence.update(protocol=module.ATTESTATION_PROTOCOL, intentSha256="4" * 64)
        authority = module.BindingAuthority(SCOPE, profile, operation_attestation=True, review_write=True)
        authority.reply(request("electBinding", binding=WINNER), True)
        stage = authority.reply(request("stageActivation", **evidence), False)
        authority.reply(request("finalizeActivation", witness=stage["witness"], **evidence), False)
        proof = {"grantId": "5" * 64, "sessionId": "6" * 32, "proofDigest": "7" * 64,
                 "successor": {"position": "1", "version": "44", "commitment": "a" * 64, "snapshot": "b" * 64}}

        def call(op, **fields):
            return request(op, **{"protocol": module.REVIEW_WRITE_PROTOCOL, **profile, **proof, **fields})

        with self.assertRaises(RuntimeError):
            authority.reply(call("confirmCommittedReview"), False)
        self.assertEqual(authority.reply(request("reserveOperation", protocol=module.OPERATION_PROTOCOL, **profile),
                                         True)["state"], "PREPARED")
        with self.assertRaises(RuntimeError):
            authority.reply(call("confirmCommittedReview"), True)
        with self.assertRaises(RuntimeError):
            authority.reply(call("observeCommittedReview"), False)
        with self.assertRaises(RuntimeError):
            authority.reply(call("confirmCommittedReview", successor={**proof["successor"], "position": "2"}), False)
        self.assertEqual(authority.operation.state, "PREPARED")
        confirmed = authority.reply(call("confirmCommittedReview"), False)
        self.assertIs(confirmed["sqliteCommitVerified"], False)
        self.assertEqual(confirmed["state"], "CONFIRMED")
        for field in ("grantId", "sessionId", "proofDigest"):
            with self.subTest(field=field), self.assertRaises(RuntimeError):
                authority.reply(call("observeCommittedReview", **{field: "b" * len(proof[field])}), False)
        observed = authority.reply(call("observeCommittedReview"), False)
        self.assertEqual({key: observed[key] for key in proof}, proof)
        self.assertEqual(observed["state"], "CONFIRMED")

    def test_neither_endpoint_can_begin_a_scope(self):
        for is_observer in (False, True):
            with self.subTest(observer=is_observer), harness() as (authority, elector, observer, _):
                peer = observer if is_observer else elector
                self.assertIsNone(exchange(authority, peer, request("begin"), observer=is_observer))
                self.assertEqual(authority.wait(timeout=5), 1)

    def test_replay_and_wrong_scope_fail_closed(self):
        for name, alter in (("replay", lambda req: req), ("scope", lambda req: {
                **req, "challenge": secrets.token_hex(16), "scope": {**SCOPE, "epochId": "wrong"}})):
            with self.subTest(name=name), harness() as (authority, _, observer, _):
                first = request("observeBinding")
                self.assertEqual(exchange(authority, observer, first, observer=True)["state"], "ABSENT")
                self.assertIsNone(exchange(authority, observer, alter(first), observer=True))
                self.assertEqual(authority.wait(timeout=5), 1)

    def test_socket_creator_cannot_impersonate_inherited_observer_and_death_closes_service(self):
        with harness() as (authority, _, observer, inherited):
            self.assertEqual(exchange(authority, observer, request("observeBinding"), observer=True)["state"], "ABSENT")
            self.assertEqual(inherited.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)[:4],
                             os.getpid().to_bytes(4, sys.byteorder))
            inherited.sendall(wire(request("observeBinding")).encode("ascii"))
            self.assertEqual(authority.wait(timeout=5), 1)
            self.assertEqual(inherited.recv(4097), b"")
        with harness() as (authority, _, observer, _):
            self.assertEqual(exchange(authority, observer, request("observeBinding"), observer=True)["state"], "ABSENT")
            stop(observer)
            self.assertEqual(authority.wait(timeout=5), 1)

    def test_already_exited_observer_cannot_publish_readiness(self):
        with harness(dead_observer_at_start=True) as (authority, _, observer, inherited):
            os.fstat(inherited.fileno())
            self.assertEqual(authority.wait(timeout=5), 1)
            self.assertEqual(observer.wait(timeout=5), -9)

    def test_production_environment_cannot_start_the_fixture_service(self):
        with harness(NODE_ENV="production") as (authority, _, _, __):
            self.assertEqual(authority.wait(timeout=5), 1)


if __name__ == "__main__":
    unittest.main()
