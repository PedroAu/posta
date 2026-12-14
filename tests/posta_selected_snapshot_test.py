"""The selected supervisor and the bundled Node consumer reject unbound snapshots."""
from contextlib import ExitStack, redirect_stderr
import hmac
import importlib.util
import io
import json
import os
import secrets
import select
import socket
import sys
import unittest

from posta_receipt_supervisor_fd6_fixture_test import SUPERVISOR, pipe, socket_pair, spawn, wire


spec = importlib.util.spec_from_file_location("selected_supervisor", SUPERVISOR)
supervisor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(supervisor)


def sign(secret, value, prefix=b"Q1\0"):
    return dict(**value, mac=hmac.digest(secret, prefix + wire(value).encode(), "sha256").hex())


class SelectedIdentityTest(unittest.TestCase):
    def test_observation_rejects_replay_and_non_read_modes_before_cas(self):
        key = secrets.token_bytes(32)
        reader = [key, "a" * 32, 1]
        request = dict(protocol="POSTA_SELECTED_INSPECTION_FD6_V1", op="observeHead",
                       sessionId=reader[1], sequence=2, digest="b" * 64, challenge="c" * 32)
        for fields in (dict(sequence=1), dict(sequence=3), dict(sequence=True), dict(sessionId="d" * 32),
                       dict(op="beginReview"), dict(op="beginApprovalWrite"), dict(grant=True), dict(digest="")):
            with self.subTest(fields=fields), self.assertRaises(RuntimeError):
                frame = sign(key, dict(request, **fields), b"QI\0")
                supervisor.selected_observation(frame, {}, {}, reader, None, None, self.fail)
        with self.assertRaises(RuntimeError):
            supervisor.selected_observation(sign(key, request, b"RI\0"), {}, {}, reader, None, None, self.fail)

    def test_exact_signed_request_only(self):
        key = secrets.token_bytes(32)
        expected = dict(pairSha256="a" * 64, invocation="1" * 32, generation="c" * 64, nodePid=42,
                        supervisorPid=43, supervisorStart="10000", nodeStart="9999", channelIno="801",
                        manifestSha256="d" * 64)
        request = dict(protocol=supervisor.SELECTED, op="hello", scope={}, challenge="1" * 32,
                       sessionId="2" * 32, selection=expected)
        self.assertEqual(supervisor.accept_selected(sign(key, request), expected, key), request)
        for bad in (sign(key, request, b"R1\0"), sign(secrets.token_bytes(32), request),
                    sign(key, dict(request, op="beginReview")), sign(key, dict(request, grant=True)),
                    dict(request, protocol=supervisor.PROTOCOL)):
            with self.assertRaises(RuntimeError):
                supervisor.accept_selected(bad, expected, key)
        for field in expected:
            modified = dict(expected, **{field: "stale"})
            with self.subTest(field=field), redirect_stderr(io.StringIO()), self.assertRaises(RuntimeError):
                supervisor.accept_selected(sign(key, dict(request, selection=modified)), expected, key)


ENTRY = r"""
import assert from 'node:assert/strict';
import {fstatSync} from 'node:fs';
import {adoptSnapshot,consumeSnapshot} from './scripts/posta-activated-e2-adoption.mjs';
const mode=process.argv[1];
const data={scope:{epochId:'one'},selection:{generation:'live'},winner:{mainDev:'2'},instance:'test'};
const healthy=()=>true;
if(mode.startsWith('read-')){
  data.selection.inspection={head:{version:'42'}};
  const observer=consumeSnapshot(await adoptSnapshot(data,healthy));
  const read=()=>observer.observe('e'.repeat(64),healthy);
  if(mode==='read-live'){
    await read();
    observer.close();
  }else await assert.rejects(read);
  await assert.rejects(read);
}else if(mode==='consume'||mode==='copy'||mode==='revoke'){
  let live=true;
  const mark=await adoptSnapshot(data,()=>live);
  assert.throws(()=>fstatSync(23),{code:'EBADF'});
  if(mode==='consume'){
    assert.equal(consumeSnapshot(mark),true);
    assert.throws(()=>consumeSnapshot(mark));
  }else if(mode==='copy'){
    assert.throws(()=>consumeSnapshot({...mark}));
    assert.throws(()=>consumeSnapshot(mark));
  }else{
    live=false;
    assert.throws(()=>consumeSnapshot(mark));
  }
}else{
  await assert.rejects(adoptSnapshot(data,healthy));
}
assert.throws(()=>fstatSync(6),{code:'EBADF'});
assert.throws(()=>fstatSync(23),{code:'EBADF'});
await assert.rejects(adoptSnapshot(data,healthy));
console.log('checked');
"""


@unittest.skipUnless(sys.platform == "linux", "literal FD6 and FD23 on Linux")
class SelectedNodeTest(unittest.TestCase):
    def exercise(self, mode):
        with ExitStack() as owned:
            server, node = socket_pair(owned, socket.SOCK_STREAM)
            server.settimeout(6)
            node.setblocking(False)
            read, write = pipe(owned)
            os.set_blocking(read.fileno(), mode == "blocking")
            secret = secrets.token_bytes(32)
            write.write({"short": secret[:-1], "extra": secret + b"X", "spent": b""}.get(mode, secret))
            if mode != "no-eof":
                write.close()
            output, sender = pipe(owned)
            pid = spawn(owned, ["node", "--input-type=module", "-e", ENTRY, mode],
                        {6: node.fileno(), 23: read.fileno(), 1: sender.fileno()})
            sender.close()
            node.close()
            read.close()
            if mode not in ("short", "extra", "spent", "no-eof", "blocking"):
                stream = owned.enter_context(server.makefile("rb"))
                frame = stream.readline(8193)
                request = json.loads(frame)
                mac = request.pop("mac")
                self.assertEqual(mac, sign(secret, request)["mac"])
                self.assertEqual(request["protocol"], supervisor.SELECTED)
                response = dict(request, instance="test", profile=supervisor.PROFILE, winner={"mainDev": "2"})
                if mode == "stale":
                    response["selection"] = {"generation": "old"}
                if mode == "grant":
                    response["profile"] = dict(response["profile"], scopeAvailable=True)
                if mode == "replayed":
                    response["challenge"] = "0" * 32
                key = secrets.token_bytes(32) if mode == "wrong-key" else secret
                data = wire(sign(key, response, b"R1\0")).encode()
                if mode == "lost":
                    server.shutdown(socket.SHUT_WR)
                elif mode == "duplicate":
                    server.sendall(data + data)
                else:
                    server.sendall(data)
                if mode.startswith("read-"):
                    reader = hmac.digest(secret, b"INSPECT\0" + wire(request).encode(), "sha256")
                    query = json.loads(stream.readline(8193))
                    query_mac = query.pop("mac")
                    self.assertEqual(query_mac, sign(reader, query, b"QI\0")["mac"])
                    self.assertEqual(query["sequence"], 1)
                    self.assertEqual(query["digest"], "e" * 64)
                    self.assertEqual(query["sessionId"], request["sessionId"])
                    reply = dict(query, head={"version": "42"}, scopeAvailable=False)
                    if mode == "read-drift":
                        reply["head"]["version"] = "43"
                    if mode == "read-grant":
                        reply["scopeAvailable"] = True
                    if mode == "read-swapped":
                        reply["digest"] = "f" * 64
                    if mode == "read-lost":
                        server.shutdown(socket.SHUT_WR)
                    else:
                        key = secret if mode == "read-bad-key" else reader
                        server.sendall(wire(sign(key, reply, b"RI\0")).encode())
            self.assertTrue(select.select([output], [], [], 7)[0])
            self.assertEqual(output.readline(64), b"checked\n")
            self.assertEqual(os.waitpid(pid, 0)[1], 0)
            self.assertEqual(server.recv(1), b"")

    def test_one_shot_adoption_and_revocation(self):
        for mode in ("consume", "copy", "revoke"):
            with self.subTest(mode=mode):
                self.exercise(mode)

    def test_inspection_requires_live_exact_read_only_reply(self):
        for mode in ("read-live", "read-drift", "read-grant", "read-swapped", "read-lost", "read-bad-key"):
            with self.subTest(mode=mode):
                self.exercise(mode)

    def test_rejects_incomplete_or_consumed_handoff(self):
        for mode in ("short", "extra", "spent", "no-eof", "blocking"):
            with self.subTest(mode=mode):
                self.exercise(mode)

    def test_rejects_lost_forged_or_replayed_reply(self):
        for mode in ("wrong-key", "replayed", "stale", "grant", "duplicate", "lost"):
            with self.subTest(mode=mode):
                self.exercise(mode)
