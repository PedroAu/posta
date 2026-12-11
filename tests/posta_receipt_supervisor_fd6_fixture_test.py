"""Run the fixture supervisor and a Node peer with literal inherited slot 6."""

from contextlib import ExitStack
from pathlib import Path
import fcntl
import json
import os
import select
import socket
import sys
import unittest

from posta_receipt_binding_authority_fixture_test import ROOT, SOURCE, WINNER, request, wire

SUPERVISOR = ROOT / "scripts" / "posta-receipt-supervisor-fd6-fixture.py"
PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_SUPERVISOR_FD6_V1"
SCOPE = {"installationId": "literal-fd6", "storeId": "main",
         "generationId": "generation", "epochId": "epoch"}
INSTANCE = "d" * 64
NODE = r"""
import {readFileSync,readSync,writeSync} from 'node:fs';
const request=readFileSync(0);
function read() {
  let frame=Buffer.alloc(0);
  while(!frame.includes(10)) {
    const chunk=Buffer.alloc(4097),count=readSync(6,chunk);
    if(!count)return null;
    frame=Buffer.concat([frame,chunk.subarray(0,count)]);
  }
  return JSON.parse(frame.toString());
}
writeSync(6,request);
const first=read();
let replay;
if(first) {
  writeSync(6,request);
  replay=read();
}
console.log(JSON.stringify({first,replay}));
"""


def spawn(owned, argv, descriptors):
    actions = []
    with ExitStack() as temporary:
        for slot, descriptor in descriptors.items():
            copy = fcntl.fcntl(descriptor, fcntl.F_DUPFD_CLOEXEC, 30)
            temporary.callback(os.close, copy)
            actions.append((os.POSIX_SPAWN_DUP2, copy, slot))
        pid = os.posix_spawnp(argv[0], argv, {
            **os.environ, "NODE_ENV": "test", "POSTA_TEST_SLICE": "1",
        }, file_actions=actions)
    owned.callback(reap, pid)
    return pid


def reap(pid):
    try:
        waiting, _ = os.waitpid(pid, os.WNOHANG)
        if waiting == 0:
            os.kill(pid, 9)
            os.waitpid(pid, 0)
    except ChildProcessError:
        pass


def pipe(owned):
    read, write = os.pipe()
    return (owned.enter_context(os.fdopen(read, "rb", buffering=0)),
            owned.enter_context(os.fdopen(write, "wb", buffering=0)))


def socket_pair(owned, kind):
    return tuple(owned.enter_context(peer) for peer in socket.socketpair(socket.AF_UNIX, kind))


def proc_start(pid):
    raw = Path(f"/proc/{pid}/stat").read_text(encoding="ascii")
    return raw[raw.rfind(")") + 2:].split()[19]


def receive(pipe_read):
    if not select.select([pipe_read], [], [], 5)[0]:
        raise AssertionError("fixture peer response timed out")
    return pipe_read.readline(4097)


@unittest.skipUnless(sys.platform == "linux", "literal Linux FD6 and kernel credentials")
class LiteralFd6FixtureTest(unittest.TestCase):
    def run_exchange(self, attack):
        with ExitStack() as owned:
            main_end, fd6 = socket_pair(owned, socket.SOCK_STREAM)
            observe_service, observer = socket_pair(owned, socket.SOCK_SEQPACKET)
            elect_service, elector = socket_pair(owned, socket.SOCK_SEQPACKET)
            main_in, main_send = pipe(owned)
            main_received, main_out = pipe(owned)
            startup, startup_send = pipe(owned)
            ready, ready_send = pipe(owned)
            node_pid = spawn(owned, ["node", "--input-type=module", "-e", NODE],
                             {0: main_in.fileno(), 1: main_out.fileno(), 6: main_end.fileno()})
            supervisor_pid = spawn(owned, [sys.executable, "-I", "-B", str(SUPERVISOR), "8", "7"],
                                   {0: startup.fileno(), 6: fd6.fileno(),
                                    7: ready_send.fileno(), 8: observer.fileno()})
            for copied in (fd6, observer, main_in, main_out, startup, ready_send):
                copied.close()

            if attack == "authority-sender":
                idle, idle_sender = pipe(owned)
                authority_pid = spawn(owned, [sys.executable, "-c", "import sys; sys.stdin.read()"],
                                      {0: idle.fileno()})
                idle.close()
            else:
                service_ready, service_sender = pipe(owned)
                authority_pid = spawn(owned, [
                    sys.executable, "-I", "-B", str(SOURCE), "--elect-fd", "7", "--observe-fd", "8",
                    "--ready-fd", "9", "--elect-pid", str(os.getpid()), "--observe-pid", str(supervisor_pid),
                    *[item for key, value in SCOPE.items() for item in (f"--{key}", value)],
                ], {7: elect_service.fileno(), 8: observe_service.fileno(), 9: service_sender.fileno()})
                service_sender.close()
                observe_service.close()
                elect_service.close()
                self.assertEqual(receive(service_ready), b"1")
                elector.settimeout(5)
                elector.sendall(wire(request("electBinding", scope=SCOPE, binding=WINNER)).encode("ascii"))
                self.assertEqual(json.loads(elector.recv(4097))["winner"], WINNER)

            startup_send.write(wire(dict(nodePid=node_pid, authorityPid=authority_pid,
                nodeStart=proc_start(node_pid),
                authorityStart="0" if attack == "stale-authority" else proc_start(authority_pid),
                bridgeStart=proc_start(os.getpid()),
                scope=SCOPE, instance=INSTANCE)).encode("ascii"))
            startup_send.close()
            if attack == "stale-authority":
                self.assertEqual(receive(ready), b"")
                return None
            self.assertEqual(receive(ready), b"1")
            hello = wire(dict(protocol=PROTOCOL, op="hello", scope=SCOPE,
                challenge="b" * 32, sessionId="c" * 32)).encode("ascii")
            if attack == "node-sender":
                # The creator retains a duplicate of the Node end. Its packet
                # has valid bytes and the same UID, but the wrong sender PID.
                main_end.sendall(hello)
                main_end.settimeout(5)
                self.assertEqual(main_end.recv(4097), b"")
                return None
            main_send.write(hello)
            main_send.close()
            if attack == "authority-sender":
                observe_service.settimeout(5)
                query = json.loads(observe_service.recv(4097))
                self.assertEqual(set(query), {"op", "protocol", "scope", "challenge"})
                self.assertEqual(query["op"], "observeBinding")
                observe_service.sendall(wire({
                    **query, "transport": "RESPONSE_RECEIVED", "state": "ELECTED",
                    "winner": {**WINNER, "mainIno": "77"},
                }).encode("ascii"))
            return json.loads(receive(main_received))

    def test_node_literal_fd6_accepts_one_hello_and_refuses_replay(self):
        answer = self.run_exchange(None)
        self.assertEqual(answer["first"]["winner"], WINNER)
        self.assertEqual(answer["first"]["instance"], INSTANCE)
        self.assertEqual(answer["first"]["profile"]["scopeAvailable"], False)
        self.assertEqual(answer["first"]["profile"]["snapshotOnly"], True)
        self.assertIsNone(answer["replay"])

    def test_node_endpoint_copy_does_not_authenticate_the_creator(self):
        self.assertIsNone(self.run_exchange("node-sender"))

    def test_stale_authority_pin_cannot_publish_readiness(self):
        self.assertIsNone(self.run_exchange("stale-authority"))

    def test_forged_authority_sender_cannot_supply_a_winner(self):
        self.assertIsNone(self.run_exchange("authority-sender")["first"])


if __name__ == "__main__":
    unittest.main()
