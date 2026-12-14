"""Run the fixture supervisor and a Node peer with literal inherited slot 6."""

from contextlib import ExitStack
from pathlib import Path
import fcntl
import hashlib
import json
import os
import select
import secrets
import socket
import sys
import tempfile
import unittest

from posta_receipt_binding_authority_fixture_test import ROOT, SOURCE, WINNER, request, wire

SUPERVISOR = ROOT / "scripts" / "posta-receipt-supervisor-fd6-fixture.py"
PROTOCOL = "POSTA_MAIN_RECEIPT_FIXTURE_SUPERVISOR_FD6_V2"
ATTESTATION = "POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_ATTESTATION_V1"
REVIEW = "POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_GRANT_FD6_V1"
REVIEW_WRITE = "POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_WRITE_GRANT_FD6_V1"
APPROVAL_WRITE = "POSTA_MAIN_RECEIPT_FIXTURE_APPROVAL_WRITE_GRANT_FD6_V1"
OPERATION = "POSTA_MAIN_RECEIPT_FIXTURE_OPERATION_AUTHORITY_V1"
REVIEW_SESSION = "c" * 32
SEED = {"operationId": "11111111-2222-4333-8444-555555555555",
        "authorityId": "2" * 64, "action": "review", "requestDigest": "3" * 64}
SCOPE = {"installationId": "literal-fd6", "storeId": "main",
         "generationId": "generation", "epochId": "epoch"}
INSTANCE = "d" * 64
PROFILE_SHA = "e" * 64
PREDECESSOR = {"position": "0", "version": "42", "commitment": "6" * 64, "snapshot": "7" * 64}
LEASE_SLOT = 10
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


COMPOUND_NODE = r"""
import {Socket} from 'node:net';
import {createInterface} from 'node:readline';
for await(const line of createInterface({input:process.stdin})){
  const {slot,frame,wrongClaim}=JSON.parse(line);
  const channel=new Socket({fd:slot,readable:true,writable:true,allowHalfOpen:true});
  const received=[];
  const answer=await new Promise((resolve,reject)=>{
    let sent=false;
    channel.on('data',chunk=>{
      received.push(chunk);
      if(!wrongClaim||!Buffer.concat(received).includes(10))return;
      if(sent){
        resolve(Buffer.concat(received).toString());
        return;
      }
      sent=true;
      const grant=JSON.parse(Buffer.concat(received).toString());
      console.log(JSON.stringify(JSON.stringify(grant)));
      received.length=0;
      const head={position:'1',version:'44',commitment:'a'.repeat(64),snapshot:'b'.repeat(64)};
      const common={scope:grant.scope,challenge:'f'.repeat(32),sessionId:grant.sessionId};
      let next;
      if(wrongClaim==='v4Inspection'||wrongClaim==='v4Write') {
        const write=wrongClaim==='v4Write';
        next={...common,protocol:write?'POSTA_MAIN_RECEIPT_FIXTURE_APPROVAL_WRITE_GRANT_FD6_V4':
          'POSTA_MAIN_RECEIPT_FIXTURE_APPROVAL_INSPECTION_GRANT_FD6_V4',
          op:write?'beginPreparedApprovalWrite':'beginPreparedApprovalInspection',parentGrantId:grant.grantId,predecessor:head,
          parentProofDigest:'9'.repeat(64)};
      } else {
        next={...common,protocol:grant.protocol,op:'confirmCommittedReview',grantId:grant.grantId,
          successor:head,proofDigest:'9'.repeat(64)};
        next[wrongClaim]='0'.repeat(next[wrongClaim].length);
      }
      channel.write(JSON.stringify(next,(_key,value)=>value&&typeof value==='object'?
        Object.fromEntries(Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0)):value)+'\n');
    });
    channel.on('end',()=>resolve(Buffer.concat(received).toString()));
    channel.on('error',error=>error.code==='ECONNRESET'?resolve(''):reject(error));
    if(frame&&slot===9)channel.end(frame);
    else if(frame)channel.write(frame);
  });
  channel.destroy();
  console.log(JSON.stringify(answer));
}
"""

CONTROLLED_AUTHORITY = r"""
import socket, sys
with socket.socket(fileno=8) as observer:
    while query := observer.recv(4097):
        sys.stdout.buffer.write(query)
        sys.stdout.buffer.flush()
        reply = sys.stdin.buffer.readline(4097)
        if not reply:
            break
        observer.sendall(reply)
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


def pin_stat(value):
    return {name: str(getattr(value, f"st_{name}")) for name in ("dev", "ino", "mode", "uid", "gid", "nlink")}


def write_chain(directory, lease, *, lease_profile=False, intent_v3=False, terminal_v3=False):
    pin = {"path": str(directory / "lease"), **pin_stat(os.fstat(lease.fileno()))}
    if lease_profile:
        pin["leaseProfile"] = "POSTA_CLOSED_E2_CUSTODY_RO_V1"
    main = {"dev": WINNER["mainDev"], "ino": WINNER["mainIno"], "mode": str(0o100600),
            "uid": str(os.getuid()), "gid": str(os.getgid()), "nlink": "1"}
    shared = {"bindingInstance": INSTANCE, "profileSha256": PROFILE_SHA, "mac": "e" * 64,
              "e2MaterialsSha256": WINNER["e2MaterialsSha256"], "handoverSha256": WINNER["handoverSha256"]}
    intent = wire({"protocol": "POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_INTENT_V3" if intent_v3 else
                   "POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_INTENT_V2", "lease": pin,
                   "genesisPin": {**main, "mode": str(0o100444)}, "backupPin": {},
                   "externalPin": {}, "genesis": PREDECESSOR, **shared}).encode("ascii")
    terminal = wire({"protocol": "POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_TERMINAL_V3" if terminal_v3 else
                     "POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_TERMINAL_V2",
                     "intentSha256": hashlib.sha256(intent).hexdigest(), "main": main, **shared}).encode("ascii")
    for name, data in (("activate-intent.json", intent), ("activate-terminal.json", terminal)):
        path = directory / name
        path.write_bytes(data)
        path.chmod(0o400)
    return {**WINNER, "bindingSha256": hashlib.sha256(terminal).hexdigest()}


def receive(pipe_read):
    if not select.select([pipe_read], [], [], 5)[0]:
        raise AssertionError("fixture peer response timed out")
    return pipe_read.readline(4097)


@unittest.skipUnless(sys.platform == "linux", "literal Linux FD6 and kernel credentials")
class LiteralFd6FixtureTest(unittest.TestCase):
    def run_exchange(self, attack, *, lease_profile=False, v3_intent=None, v3_terminal=None,
                     readonly_lease=None, startup_rejection=False, chain_rejection=False):
        with ExitStack() as owned:
            root = Path(owned.enter_context(tempfile.TemporaryDirectory()))
            directory = root / "main.activation"
            directory.mkdir(mode=0o700)
            directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            owned.callback(os.close, directory_fd)
            if readonly_lease is None:
                readonly_lease = lease_profile
            if readonly_lease:
                with open(directory / "lease", "xb") as created:
                    os.fchmod(created.fileno(), 0o600)
                lease = owned.enter_context(open(directory / "lease", "rb"))
            else:
                lease = owned.enter_context(open(directory / "lease", "x+b"))
                os.fchmod(lease.fileno(), 0o600)
            fcntl.flock(lease.fileno(), fcntl.LOCK_EX)
            binding = write_chain(directory, lease, lease_profile=lease_profile,
                                  intent_v3=lease_profile if v3_intent is None else v3_intent,
                                  terminal_v3=lease_profile if v3_terminal is None else v3_terminal)
            stage_fault = attack in ("lost-stage-ack", "lost-final-ack", "stage-ack-unlock")
            wrong_claim = {"confirm-wrong-grant": "grantId", "confirm-wrong-session": "sessionId",
                           "review-tries-v4-inspection": "v4Inspection",
                           "approval-tries-v4-inspection": "v4Inspection",
                           "review-tries-v4-write": "v4Write", "approval-tries-v4-write": "v4Write"}.get(attack)
            approval_mode = attack in ("approval-tries-review", "approval-tries-v4-inspection", "approval-tries-v4-write")
            crossed_approval = attack in ("approval-tries-review", "review-tries-approval")
            seed = {**SEED, "action": "approve", "revision": "seeded-revision"} if approval_mode else SEED
            supervisor_write = bool(wrong_claim) or crossed_approval or attack in ("write-use-inspect", "write-cas-read-only")
            authority_write = bool(wrong_claim) or crossed_approval or attack == "write-use-inspect"
            review_after_signal = bool(wrong_claim) or crossed_approval or attack in ("review-absent", "review-wrong-session", "review-caller-field",
                                               "review-lease-unlock", "review-peer-loss", "write-use-inspect",
                                               "inspect-use-write", "write-cas-read-only")
            compound = stage_fault or review_after_signal or attack in (
                "early-hello", "missing-fd9", "pre-signal-death", "signal-tamper", "signal-unlock", "forged-stage-pid",
                "review-early",
            )
            main_end, fd6 = socket_pair(owned, socket.SOCK_STREAM)
            node_slots, supervisor_slots = {}, {}
            if compound:
                completion_end, signal = socket_pair(owned, socket.SOCK_STREAM)
                node_slots[9] = completion_end.fileno()
                if attack != "missing-fd9":
                    supervisor_slots[9] = signal.fileno()
            observe_service, observer = socket_pair(owned, socket.SOCK_SEQPACKET)
            elect_service, elector = socket_pair(owned, socket.SOCK_SEQPACKET)
            main_in, main_send = pipe(owned)
            main_received, main_out = pipe(owned)
            startup, startup_send = pipe(owned)
            ready, ready_send = pipe(owned)
            node_pid = spawn(owned, ["node", "--input-type=module", "-e", COMPOUND_NODE if compound else NODE],
                             {0: main_in.fileno(), 1: main_out.fileno(), 6: main_end.fileno(),
                              LEASE_SLOT: lease.fileno(), **node_slots})
            if attack not in ("await-unlock", "signal-unlock", "stage-ack-unlock", "review-lease-unlock"):
                lease.close()
            ready_slot = 11 if compound else 9
            command = [sys.executable, "-I", "-B", str(SUPERVISOR), "8", str(ready_slot)]
            if compound:
                command.append("9")
            if supervisor_write:
                command.append("--approval-write" if approval_mode else "--review-write")
            supervisor_pid = spawn(owned, command,
                                   {0: startup.fileno(), 6: fd6.fileno(), 7: directory_fd,
                                    8: observer.fileno(), ready_slot: ready_send.fileno(), **supervisor_slots})
            if compound:
                completion_end.close()
                signal.close()
            for copied in (fd6, main_in, main_out, startup, ready_send):
                copied.close()
            if attack != "forged-stage-pid":
                observer.close()

            controlled = stage_fault or attack in ("await-unlock", "await-terminal-aba", "review-lease-unlock", "review-peer-loss")
            if controlled:
                control, reply_sender = pipe(owned)
                query_reader, query_sender = pipe(owned)
                authority_pid = spawn(owned, [sys.executable, "-c", CONTROLLED_AUTHORITY],
                                      {0: control.fileno(), 1: query_sender.fileno(), 8: observe_service.fileno()})
                for copied in (control, query_sender, observe_service):
                    copied.close()
            elif attack == "authority-sender":
                idle, idle_sender = pipe(owned)
                authority_pid = spawn(owned, [sys.executable, "-c", "import sys; sys.stdin.read()"],
                                      {0: idle.fileno()})
                idle.close()
            else:
                service_ready, service_sender = pipe(owned)
                service_fds = {7: elect_service.fileno(), 8: observe_service.fileno(), 9: service_sender.fileno()}
                operation_args = []
                if compound:
                    bootstrap = root / "operation-bootstrap"
                    launcher = os.getppid()
                    bootstrap_protocol = ("POSTA_MAIN_RECEIPT_FIXTURE_APPROVAL_WRITE_BOOTSTRAP_V3" if approval_mode
                                          else "POSTA_MAIN_RECEIPT_FIXTURE_REVIEW_WRITE_BOOTSTRAP_V2" if authority_write
                                          else "POSTA_MAIN_RECEIPT_FIXTURE_OPERATION_BOOTSTRAP_V1")
                    pinned = {"protocol": bootstrap_protocol, "scope": SCOPE, "instance": INSTANCE, "binding": binding, "profileSha256": PROFILE_SHA,
                        "predecessor": PREDECESSOR, "seed": seed,
                        "launcher": {"pid": launcher, "startTime": proc_start(launcher),
                            "bootId": Path("/proc/sys/kernel/random/boot_id").read_text(encoding="ascii").strip()}}
                    raw = wire(pinned).encode("ascii")
                    bootstrap.write_bytes(raw)
                    bootstrap.chmod(0o400)
                    descriptor = owned.enter_context(open(bootstrap, "rb"))
                    service_fds[10] = descriptor.fileno()
                    operation_args = ["--operation-bootstrap-fd", "10", "--operation-bootstrap-sha256",
                                      hashlib.sha256(raw).hexdigest(), "--operation-attestation"]
                    if authority_write:
                        operation_args.append("--review-write")
                    if approval_mode:
                        operation_args.append("--approval-write")
                authority_pid = spawn(owned, [
                    sys.executable, "-I", "-B", str(SOURCE), "--elect-fd", "7", "--observe-fd", "8",
                    "--ready-fd", "9", "--elect-pid", str(os.getpid()), "--observe-pid", str(supervisor_pid),
                    *[item for key, value in SCOPE.items() for item in (f"--{key}", value)], *operation_args,
                ], service_fds)
                service_sender.close()
                observe_service.close()
                elect_service.close()
                self.assertEqual(receive(service_ready), b"1")
                elector.settimeout(5)
                elector.sendall(wire(request("electBinding", scope=SCOPE, binding=binding)).encode("ascii"))
                self.assertEqual(json.loads(elector.recv(4097))["winner"], binding)

            startup_send.write(wire(dict(nodePid=node_pid, authorityPid=authority_pid,
                nodeStart=proc_start(node_pid),
                authorityStart="0" if attack == "stale-authority" else proc_start(authority_pid),
                bridgeStart=proc_start(os.getpid()),
                scope=SCOPE, instance=INSTANCE, **({"compoundBinding": binding, "compoundPredecessor": PREDECESSOR,
                    "compoundSeed": seed, "compoundSessionId": REVIEW_SESSION} if compound else {}), pin={
                    "activationDirectory": pin_stat(os.fstat(directory_fd)),
                    "profileSha256": PROFILE_SHA, "leaseSlot": LEASE_SLOT,
                    **({"leaseProfile": "POSTA_CLOSED_E2_CUSTODY_RO_V1"} if lease_profile else {}),
                })).encode("ascii"))
            startup_send.close()
            if attack in ("stale-authority", "missing-fd9") or startup_rejection:
                self.assertEqual(receive(ready), b"")
                return None
            self.assertEqual(receive(ready), b"1")
            hello = wire(dict(protocol=PROTOCOL, op="hello", scope=SCOPE,
                challenge="b" * 32, sessionId=REVIEW_SESSION)).encode("ascii")
            review = dict(protocol=REVIEW, op="beginReview", scope=SCOPE, challenge="b" * 32,
                          sessionId=REVIEW_SESSION)
            if compound:
                main_end.close()
                completion = wire({
                    "protocol": "POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_COMPLETE_V1",
                    "instance": INSTANCE, "bindingSha256": binding["bindingSha256"],
                })
                if attack == "pre-signal-death":
                    os.kill(authority_pid, 9)
                evidence = dict(scope=SCOPE, instance=INSTANCE, binding=binding, profileSha256=PROFILE_SHA,
                    predecessor=PREDECESSOR, intentSha256=hashlib.sha256(
                        (directory / "activate-intent.json").read_bytes()).hexdigest())
                if attack == "forged-stage-pid":
                    # This process retains the exact observer socket and owns
                    # the same UID/GID. SCM_CREDENTIALS must reject its PID.
                    observer.sendall(wire(request("stageActivation", protocol=ATTESTATION, **evidence)).encode("ascii"))
                    _, authority_status = os.waitpid(authority_pid, 0)
                    self.assertEqual(os.waitstatus_to_exitcode(authority_status), 1)
                if attack == "signal-tamper":
                    terminal = directory / "activate-terminal.json"
                    terminal.chmod(0o600)
                    terminal.write_bytes(terminal.read_bytes() + b" ")
                    terminal.chmod(0o400)
                if attack == "signal-unlock":
                    fcntl.flock(lease.fileno(), fcntl.LOCK_UN)
                slot = 6 if attack in ("early-hello", "pre-signal-death", "forged-stage-pid", "review-early") else 9
                frame = hello.decode("ascii") if attack == "early-hello" else completion if slot == 9 else None
                if attack == "review-early":
                    frame = wire(review)
                main_send.write(wire({"slot": slot, "frame": frame}).encode("ascii"))
                if chain_rejection:
                    main_send.close()
                    self.assertEqual(json.loads(receive(main_received)), "")
                    _, status = os.waitpid(supervisor_pid, 0)
                    self.assertEqual(os.waitstatus_to_exitcode(status), 1)
                    return None
                if not review_after_signal:
                    main_send.close()
                if controlled:
                    stage = json.loads(receive(query_reader))
                    self.assertEqual(stage, request("stageActivation", protocol=ATTESTATION,
                        challenge=stage["challenge"], **evidence))
                    witness = secrets.token_hex(32)
                    if attack == "stage-ack-unlock":
                        fcntl.flock(lease.fileno(), fcntl.LOCK_UN)
                    if attack != "lost-stage-ack":
                        reply_sender.write(wire({**stage, "state": "STAGED", "witness": witness,
                                                 "transport": "RESPONSE_RECEIVED"}).encode("ascii"))
                    if attack == "lost-final-ack" or review_after_signal:
                        final = json.loads(receive(query_reader))
                        self.assertEqual(final, request("finalizeActivation", protocol=ATTESTATION,
                            challenge=final["challenge"], witness=witness, **evidence))
                        self.assertNotEqual(final["challenge"], stage["challenge"])
                        if review_after_signal:
                            reply_sender.write(wire({**final, "state": "FINALIZED",
                                                     "transport": "RESPONSE_RECEIVED"}).encode("ascii"))
                if review_after_signal:
                    acknowledged = json.loads(json.loads(receive(main_received)))
                    self.assertIs(acknowledged["accepted"], True)
                    operation = {key: evidence[key] for key in ("scope", "instance", "binding", "profileSha256", "predecessor")}
                    operation["seed"] = seed
                    if not controlled:
                        op = "observeOperation" if attack == "review-absent" else "reserveOperation"
                        elector.sendall(wire(request(op, protocol=OPERATION, **operation)).encode("ascii"))
                        self.assertEqual(json.loads(elector.recv(4097))["state"],
                                         "ABSENT" if attack == "review-absent" else "PREPARED")
                    if attack == "review-wrong-session":
                        review["sessionId"] = "0" * 32
                    if attack == "review-caller-field":
                        review["seed"] = SEED
                    if wrong_claim or attack in ("inspect-use-write", "write-cas-read-only", "approval-tries-review"):
                        review.update(protocol=REVIEW_WRITE, op="beginReviewWrite")
                    if attack in ("review-tries-approval", "approval-tries-v4-inspection", "approval-tries-v4-write"):
                        review.update(protocol=APPROVAL_WRITE, op="beginApprovalWrite")
                    main_send.write(wire({"slot": 6, "frame": wire(review), "wrongClaim": wrong_claim}).encode("ascii"))
                    main_send.close()
                    if wrong_claim:
                        issued = json.loads(json.loads(receive(main_received)))
                        self.assertIs(issued["fixtureWriteOnly"], True)
                        self.assertEqual(issued["sessionId"], REVIEW_SESSION)
                        self.assertRegex(issued["grantId"], r"^[a-f0-9]{64}$")
                    if controlled:
                        observed = json.loads(receive(query_reader))
                        self.assertEqual(observed, request("observeOperation", protocol=OPERATION,
                            challenge=observed["challenge"], **operation))
                        if attack == "review-lease-unlock":
                            fcntl.flock(lease.fileno(), fcntl.LOCK_UN)
                            reply_sender.write(wire({**observed, "state": "PREPARED", "successor": None,
                                "transport": "RESPONSE_RECEIVED", "simulatorOnly": True,
                                "sqliteCommitVerified": False}).encode("ascii"))
                        else:
                            os.kill(authority_pid, 9)
                self.assertEqual(json.loads(receive(main_received)), "")
                _, status = os.waitpid(supervisor_pid, 0)
                self.assertEqual(os.waitstatus_to_exitcode(status), 1)
                if attack == "stage-ack-unlock":
                    self.assertEqual(receive(query_reader), b"")
                return None
            if attack == "node-sender":
                # The creator retains a duplicate of the Node end. Its packet
                # has valid bytes and the same UID, but the wrong sender PID.
                main_end.sendall(hello)
                main_end.settimeout(5)
                self.assertEqual(main_end.recv(4097), b"")
                return None
            main_send.write(hello)
            main_send.close()
            if controlled:
                query = json.loads(receive(query_reader))
                self.assertEqual(set(query), {"op", "protocol", "scope", "challenge"})
                self.assertEqual((query["op"], query["scope"]), ("observeBinding", SCOPE))
                if attack == "await-unlock":
                    # The harness deliberately releases the Node description's
                    # lock after the supervisor has sent observeBinding.
                    fcntl.flock(lease.fileno(), fcntl.LOCK_UN)
                else:
                    terminal = directory / "activate-terminal.json"
                    original = terminal.read_bytes()
                    before = terminal.stat().st_ctime_ns
                    terminal.chmod(0o600)
                    terminal.write_bytes(original + b" ")
                    terminal.write_bytes(original)
                    terminal.chmod(0o400)
                    self.assertEqual(terminal.read_bytes(), original)
                    self.assertNotEqual(terminal.stat().st_ctime_ns, before)
                reply_sender.write(wire({
                    **query, "transport": "RESPONSE_RECEIVED", "state": "ELECTED", "winner": binding,
                }).encode("ascii"))
            elif attack == "authority-sender":
                observe_service.settimeout(5)
                query = json.loads(observe_service.recv(4097))
                self.assertEqual(set(query), {"op", "protocol", "scope", "challenge"})
                self.assertEqual(query["op"], "observeBinding")
                observe_service.sendall(wire({
                    **query, "transport": "RESPONSE_RECEIVED", "state": "ELECTED",
                    "winner": {**binding, "mainIno": "77"},
                }).encode("ascii"))
            return json.loads(receive(main_received)), binding

    def test_node_literal_fd6_accepts_one_hello_and_refuses_replay(self):
        answer, binding = self.run_exchange(None)
        self.assertEqual(answer["first"]["winner"], binding)
        self.assertEqual(answer["first"]["instance"], INSTANCE)
        self.assertEqual(answer["first"]["profile"]["scopeAvailable"], False)
        self.assertEqual(answer["first"]["profile"]["snapshotOnly"], True)
        self.assertIs(answer["first"]["profile"]["leaseObserved"], True)
        self.assertIsNone(answer["replay"])

    def test_node_endpoint_copy_does_not_authenticate_the_creator(self):
        self.assertIsNone(self.run_exchange("node-sender"))

    def test_stale_authority_pin_cannot_publish_readiness(self):
        self.assertIsNone(self.run_exchange("stale-authority"))

    def test_rechecks_lease_after_authority_wait(self):
        self.assertIsNone(self.run_exchange("await-unlock")[0]["first"])

    def test_rechecks_terminal_after_authority_wait_with_restored_bytes(self):
        self.assertIsNone(self.run_exchange("await-terminal-aba")[0]["first"])

    def test_forged_authority_sender_cannot_supply_a_winner(self):
        self.assertIsNone(self.run_exchange("authority-sender")[0]["first"])

    def test_compound_requires_signal_slot_before_ready(self):
        self.assertIsNone(self.run_exchange("missing-fd9"))

    def test_compound_readonly_custody_profile_accepts_v3_chain(self):
        # Activation completes; the later review is refused only because CAS reports ABSENT.
        self.assertIsNone(self.run_exchange("review-absent", lease_profile=True))

    def test_readonly_custody_profile_is_not_a_noncompound_fallback(self):
        self.assertIsNone(self.run_exchange(None, lease_profile=True, startup_rejection=True))

    def test_readonly_custody_profile_requires_v3_intent_and_terminal(self):
        for incompatible in ({"v3_intent": False}, {"v3_terminal": False}):
            with self.subTest(incompatible=incompatible):
                self.assertIsNone(self.run_exchange("review-absent", lease_profile=True,
                                                    chain_rejection=True, **incompatible))

    def test_legacy_v2_rejects_readonly_lease_without_profile(self):
        self.assertIsNone(self.run_exchange("review-absent", readonly_lease=True,
                                            startup_rejection=True))

    def test_compound_readonly_custody_profile_rechecks_lock_at_signal(self):
        self.assertIsNone(self.run_exchange("signal-unlock", lease_profile=True))

    def test_compound_refuses_exact_hello_with_healthy_cas_before_signal(self):
        self.assertIsNone(self.run_exchange("early-hello"))

    def test_compound_rejects_tampered_terminal_and_unlock_at_signal(self):
        for attack in ("signal-tamper", "signal-unlock"):
            with self.subTest(attack=attack):
                self.assertIsNone(self.run_exchange(attack))

    def test_compound_cas_death_closes_fd6_while_waiting_for_signal(self):
        self.assertIsNone(self.run_exchange("pre-signal-death"))

    def test_compound_attestation_authenticates_observer_pid(self):
        self.assertIsNone(self.run_exchange("forged-stage-pid"))

    def test_compound_closes_on_lost_stage_or_finalize_ack(self):
        for attack in ("lost-stage-ack", "lost-final-ack"):
            with self.subTest(attack=attack):
                self.assertIsNone(self.run_exchange(attack))

    def test_compound_rechecks_lease_after_stage_ack_before_finalize(self):
        self.assertIsNone(self.run_exchange("stage-ack-unlock"))

    def test_review_grant_rejects_early_requests(self):
        self.assertIsNone(self.run_exchange("review-early"))

    def test_review_grant_requires_prepared_operation(self):
        self.assertIsNone(self.run_exchange("review-absent"))

    def test_review_grant_refuses_foreign_session_and_caller_seed_with_prepared_operation(self):
        for attack in ("review-wrong-session", "review-caller-field"):
            with self.subTest(attack=attack):
                self.assertIsNone(self.run_exchange(attack))

    def test_review_grant_reproves_live_authority_and_lease_after_observation(self):
        for attack in ("review-lease-unlock", "review-peer-loss"):
            with self.subTest(attack=attack):
                self.assertIsNone(self.run_exchange(attack))

    def test_review_grant_rejects_crossed_modes_with_prepared_operation(self):
        for attack in ("inspect-use-write", "write-use-inspect", "write-cas-read-only"):
            with self.subTest(attack=attack):
                self.assertIsNone(self.run_exchange(attack))

    def test_commit_confirmation_refuses_swapped_grant_and_session(self):
        for attack in ("confirm-wrong-grant", "confirm-wrong-session"):
            with self.subTest(attack=attack):
                self.assertIsNone(self.run_exchange(attack))

    def test_approval_and_review_wire_modes_reject_each_other_with_exact_prepared_seed(self):
        for attack in ("review-tries-approval", "approval-tries-review"):
            with self.subTest(attack=attack):
                self.assertIsNone(self.run_exchange(attack))

    def test_legacy_grants_cannot_request_v4_approval_on_literal_fd6(self):
        for attack in ("review-tries-v4-inspection", "approval-tries-v4-inspection",
                       "review-tries-v4-write", "approval-tries-v4-write"):
            with self.subTest(attack=attack):
                self.assertIsNone(self.run_exchange(attack))


if __name__ == "__main__":
    unittest.main()
