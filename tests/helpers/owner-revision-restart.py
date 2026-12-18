"""Synthetic Linux launcher. Keep the Python end of FD6 out of the Node worker."""
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import secrets
import select
import socket
import subprocess
import sys
import uuid
import time

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from scripts.posta_supervisor_operation_scope import _canonical
from scripts.posta_supervisor_owner_dispatch import claim_owner_dispatch
from scripts.posta_supervisor_owner_revision import (
    OwnerRevisionLiveNegotiation, validate_live_launcher, OwnerRevisionWriteNegotiation, validate_write_launcher)


class TestClock:
    """Synthetic deterministic offset for an unprivileged lab only."""
    def __init__(self):
        self.offset = time.time_ns() - time.monotonic_ns()

    def sample(self):
        tick = time.monotonic_ns()
        now = self.offset + tick
        return dict(source='linux-adjtimex', bootId=Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
                    kernelState=0, kernelStatus=0, realtimeNs=str(now), monotonicNs=str(tick),
                    maxErrorNs='1000000', lowerNs=str(now-1000000), upperNs=str(now+1000000))


def pair(kind):
    # Keep all original endpoints above the fixed numbers used at exec.
    endpoints = []
    for original in socket.socketpair(socket.AF_UNIX, kind):
        endpoints.append(socket.socket(fileno=fcntl.fcntl(original, fcntl.F_DUPFD_CLOEXEC, 64)))
        original.close()
    return endpoints


def main():
    if sys.platform != 'linux' or os.geteuid() == 0 or os.environ.get('NODE_ENV') != 'test':
        raise RuntimeError('isolated test required')
    scenario = sys.argv[-1]
    past = scenario in ('past-writer', 'past-revision', 'past-charged-writer')
    if past:
        scenario = sys.argv[-1] = scenario.removeprefix('past-')
    # A V5 login issued under this clock expires about 40 s after its commit.
    expiring = scenario in ('expiring-writer', 'expiring-charged-writer')
    if expiring:
        scenario = sys.argv[-1] = scenario.removeprefix('expiring-')
    # A direct V5 login uses the charged pair. Its worker sends the one FD9
    # request itself, standing in for the HTTP application.
    charged = scenario == 'charged-writer'
    if charged:
        scenario = sys.argv[-1] = 'writer'
    logout_recovery = scenario in ('logout-recovery', 'logout-terminal')
    if logout_recovery:
        scenario = sys.argv[-1] = scenario.removeprefix('logout-')
    # A charged HTTP-login pair whose worker begins without the FD9 charge.
    uncharged = scenario == 'uncharged-http-writer'
    # A misconfigured launcher: HTTP V5 login and an FD9 limiter that is not
    # bound to this ordinary FD6 writer. The supervisor must refuse the begin.
    ordinary = scenario == 'ordinary-http-writer'
    if uncharged or ordinary:
        scenario = sys.argv[-1] = 'http-writer'
    # Packaged V5 review, approval and logout: the same normal per-operation
    # pair as the V4 packaged review. The ledger is reopened, never provisioned.
    if scenario in ('packaged-v5-revision', 'packaged-v5-logout'):
        scenario = 'packaged-revision'
    # A later packaged V5 login on the charged pair reopens the same ledger.
    relogin = scenario == 'packaged-v5-relogin-writer'
    if relogin:
        scenario = 'packaged-v5-writer'
    # Packaged V5 login: the charged V5 pair. A refused launcher or runtime
    # never speaks on FD6, so its supervisor sees only the EOF.
    v5 = scenario in ('packaged-v5-writer', 'packaged-v5-refused-writer')
    refuse_v5 = scenario == 'packaged-v5-refused-writer'
    if v5:
        scenario = 'packaged-writer'
    login_http = charged or scenario in ('http-writer', 'packaged-writer')
    packaged = scenario.startswith('packaged-')
    if packaged:
        scenario = scenario.removeprefix('packaged-')
    revoke_read = packaged and scenario == 'revoke-read'
    if revoke_read:
        scenario = 'coordinator'
    channels = ()
    if packaged or scenario in ('http-writer', 'coordinator'):
        # These independent stream sockets lead only to the local test peer.
        # Reserve their launcher numbers before installing the FD6/7 pair.
        channels = (23, 24)
        for source, target in zip((6, 7), channels):
            os.dup2(source, target)
            os.set_blocking(target, False)
            os.close(source)
        if scenario == 'http-writer':
            scenario = 'writer'
    if packaged:
        pin = os.open('/run/credentials/owner-pin.sha256', os.O_RDONLY | os.O_NOFOLLOW)
        os.dup2(pin, 25)
        os.close(pin)
        channels += (25,)
    grant_test = scenario.startswith('grant-')
    with os.fdopen(0 if grant_test else 4, 'rb') as pins:
        selection = json.loads(pins.read(16385))
    digest = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    if packaged:
        selection, digest = selection
    limiter = None
    if login_http:
        selection, limit_path, *anchor = selection
        application_limit, limiter = pair(socket.SOCK_STREAM)
        application_limit.setblocking(False)
        os.dup2(application_limit.fileno(), 37)
        application_limit.close()
        channels += (37,)
    revision_recovery = scenario in ('revision-repair', 'revision-terminal')
    write = revision_recovery or scenario in ('writer', 'recovery', 'terminal', 'revision') or grant_test
    recovery = revision_recovery or scenario in ('recovery', 'terminal') or scenario.startswith('grant-recovery')
    mode = dict(mode='normal', recoveryRequestSha256=None) if write else {}
    clock = TestClock()
    if past:
        # Only the pre-crash login and logout grant use this older wall time.
        clock.offset -= 8 * 86400 * 1_000_000_000
    elif expiring:
        clock.offset -= 7 * 86400 * 1_000_000_000 - 40 * 1_000_000_000
    if recovery:
        from scripts.posta_supervisor_owner_revision import recovery_request_digest
        selection, operation = selection
        stamp = recovery_request_digest(selection, operation)
        mode = dict(mode='recovery', recoveryRequestSha256=stamp)
        owner = OwnerRevisionWriteNegotiation(selection, mode='recovery', recovery=operation,
                                              recovery_request_sha256=stamp)
    elif login_http and not ordinary:
        if charged or v5:
            # The V5 profiles go through the launcher: V5 grant only.
            from scripts.posta_supervisor_owner_launcher import (
                V5, select_owner_negotiation, select_owner_profile_from_anchor)
            anchor_bytes = anchor[0].encode('ascii')
            profile = select_owner_profile_from_anchor(anchor_bytes, selection)
            if profile != V5:
                raise RuntimeError('the pinned anchor is not V5')
            owner = select_owner_negotiation(profile, selection, clock_sampler=clock, channel=limiter,
                                             limit_path=limit_path, anchor_bytes=anchor_bytes)
        else:
            owner = OwnerRevisionWriteNegotiation.for_http_login(
                selection, clock_sampler=clock, channel=limiter, limit_path=limit_path)
    elif write:
        owner = OwnerRevisionWriteNegotiation(selection, mode='normal', clock_sampler=clock)
    else:
        owner = OwnerRevisionLiveNegotiation(selection)
    scope, supervisor = pair(socket.SOCK_SEQPACKET)
    inert, sender = pair(socket.SOCK_SEQPACKET)
    control, monitor = pair(socket.SOCK_SEQPACKET)
    domain, application = pair(socket.SOCK_STREAM)
    identity = dict(
        localGeneration=str(uuid.uuid4()), bootId=Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
        supervisorInvocationId=secrets.token_hex(16), senderInvocationId=secrets.token_hex(16),
        coordinatorInvocationId=os.environ['INVOCATION_ID'], scopeInode=os.fstat(scope.fileno()).st_ino,
        coordinatorInode=os.fstat(inert.fileno()).st_ino, senderInode=os.fstat(sender.fileno()).st_ino,
        releaseSha256=digest)
    supervisor.settimeout(12)

    bridge = os.fdopen(5, 'r+b', buffering=0) if revoke_read or revision_recovery or scenario in ('writer', 'recovery', 'terminal', 'revision') else None
    scope_id = binding = dispatch = durable = ledger = None
    refused = False

    def authorize():
        nonlocal dispatch, durable, ledger
        frame = json.loads(bridge.readline(16385))
        if 'reply' in frame:
            response = json.dumps(frame['reply'], separators=(',', ':')).encode('ascii')
            try:
                accepted = durable.finish(response, identity, selection)
            except RuntimeError:
                if scenario != 'revision-terminal' or frame['reply']['result']['remoteState'] != 'PREPARED':
                    raise
                owner.close()
                bridge.write(b'terminal-refused\n')
                return
            if accepted != response:
                raise RuntimeError('ledger response changed')
        else:
            method = frame['method']
            terminal = scenario in ('terminal', 'revision-terminal') and dispatch is None
            if terminal:
                if method != 'observe':
                    raise RuntimeError('expected terminal observation')
                from scripts.posta_supervisor_owner_dispatch import (
                    claim_owner_terminal, claim_owner_revision_terminal,
                    claim_owner_logout_terminal, claim_owner_logout_cancellation_terminal)
                if logout_recovery:
                    claim = (claim_owner_logout_cancellation_terminal
                             if binding['operationKind'] == 'reconcile-uncommitted' else claim_owner_logout_terminal)
                else:
                    claim = claim_owner_revision_terminal if revision_recovery else claim_owner_terminal
                dispatch = claim(owner, identity, selection, scope_id=scope_id,
                                                binding=binding, authority=frame['authority'],
                                                predecessor=frame['predecessor'], successor=frame['successor'])
            elif method == 'discoverPrepared' and binding['operationKind'] == 'reconcile-uncommitted':
                from scripts.posta_supervisor_owner_dispatch import (
                    claim_owner_cancellation, claim_owner_logout_cancellation)
                claim = claim_owner_logout_cancellation if logout_recovery else claim_owner_cancellation
                dispatch = claim(owner, identity, selection, scope_id=scope_id,
                                 binding=binding, authority=frame['authority'], predecessor=frame['predecessor'])
            elif method == 'discoverPrepared':
                from scripts.posta_supervisor_owner_dispatch import (
                    claim_owner_recovery, claim_owner_revision_recovery, claim_owner_logout_recovery)
                claim = (claim_owner_logout_recovery if logout_recovery else
                         claim_owner_revision_recovery if revision_recovery else claim_owner_recovery)
                dispatch = claim(owner, identity, selection, scope_id=scope_id,
                                                binding=binding, authority=frame['authority'],
                                                predecessor=frame['predecessor'], successor=frame['successor'])
            if method == 'reserve':
                dispatch = claim_owner_dispatch(owner, identity, selection, scope_id=scope_id,
                                                binding=binding, authority=frame['authority'],
                                                predecessor=frame['predecessor'])
            if method == 'finalizeCancellation':
                dispatch.pin_cancellation(binding, frame['successor'], identity, selection)
            if method == 'confirm' and not recovery:
                dispatch.pin_commit(binding, frame['successor'], identity, selection)
            body = frame['body'].encode('ascii')
            if terminal or method in ('reserve', 'discoverPrepared'):
                from tests.posta_authority_v2_dispatch_openat_test import MODULE as v2, anchor
                from scripts.posta_supervisor_owner_binding import BoundOwnerLedgerDispatch
                # Only the parent has this lab link. Never send ledger material
                # to the Node coordinator, or derive a filename from an RPC.
                settings = (Path(frame['journal']), dict(anchor(), **frame['authority']),
                            bytes.fromhex(frame['labKey']))
                opener = (BoundOwnerLedgerDispatch.reopen_revision if revision_recovery else
                          BoundOwnerLedgerDispatch.reopen if recovery or relogin or scenario == 'revision'
                          else BoundOwnerLedgerDispatch.provision)
                try:
                    ledger = opener(v2, *settings, selection)
                    durable = BoundOwnerLedgerDispatch(dispatch, v2, ledger)
                except RuntimeError:
                    owner.close()
                    bridge.write(b'ledger-refused\n')
                    return
            if durable.authorize(method, body, identity, selection) is not True:
                raise RuntimeError('ledger refused dispatch')
        bridge.write(b'ok\n')

    def respond():
        nonlocal scope_id, binding, refused
        raw = supervisor.recv(4097)
        request = json.loads(raw)
        if len(raw) > 4096 or raw != _canonical(request):
            raise RuntimeError('bad frame')
        # Attribute the refusal: this pair is charged-login only and has no
        # charge, or it is an ordinary writer asked to grant a V5 login.
        begin = not refused and request.get('op') == 'begin'
        expected_refusal = begin and (
            (uncharged and owner._login_peer is not None and owner._login_admitted is False)
            or (ordinary and owner._login_peer is None and request.get('action') == 'auth.login.v5'))
        try:
            response = owner.respond(request, identity, selection)
        except RuntimeError:
            # Only the expected refusal of an uncharged begin ends quietly.
            # The negotiation is already closed. Half-close FD6 for the worker.
            if not expected_refusal:
                raise
            refused = True
            supervisor.shutdown(socket.SHUT_WR)
            return
        if request['op'] == 'begin':
            scope_id = response['scopeId']
            binding = {key: request[key] for key in
                       ('operationId', 'operationUuid', 'requestDigest', 'operationKind', 'action')}
            if scenario == 'grant-clock':
                response['clock']['kernelStatus'] = 64
            elif scenario == 'grant-stale':
                response['clock']['monotonicNs'] = '1'
            elif scenario == 'grant-digest':
                response['requestDigest'] = '0'*64
            elif scenario == 'grant-send':
                response['send'] = True
        if request['op'] == 'end' and scenario == 'grant-end':
            response['scopeId'] = 'f'*64
        supervisor.sendall(_canonical(response))

    # Exercise the actual launcher validator, preserving its handoff over a
    # private packet socket. The inventory is synthetic, not a systemd release.
    protocol = 'POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V3' if write else 'POSTA_SUPERVISOR_OPERATION_SCOPE_V1'
    request = dict(protocol=protocol, op='mode',
                   phase='launcher', requestId=secrets.token_hex(16))
    scope.sendall(_canonical(request))
    respond()
    raw = scope.recv(4097)
    reply = json.loads(raw)
    if raw != _canonical(reply):
        raise RuntimeError('noncanonical handoff')
    stamp = (validate_write_launcher(request, reply, selection, mode=mode['mode'],
                                     recovery_request_sha256=mode['recoveryRequestSha256']) if write
             else validate_live_launcher(request, reply, selection))
    monitor.sendall(_canonical(dict(identity=identity, selection=selection, launcherSha256=stamp,
                                    launcherRequestId=request['requestId'], **mode)))
    clients = {6:scope, 7:domain, 8:control, 27:application, 34:inert}
    for fd, client in clients.items():
        client.setblocking(False)
        os.dup2(client.fileno(), fd)
        client.close()
    # FD3 is the Node test runner's private IPC. No second copy may keep it
    # alive after exec. The worker never owns the issuing end of FD6.
    passed = tuple(clients) if grant_test else (3, *clients, *channels)
    environment = os.environ.copy()
    if packaged:
        environment.update(POSTA_INTAKE_ROLE='coordinator', POSTA_WITNESS_OBSERVE_FD='24',
                           POSTA_AUTHORITY_V2_CHANNEL='1', POSTA_COORDINATOR_ANCHOR_FD='25',
                           CREDENTIALS_DIRECTORY='/run/credentials/posta-intake-coordinator.service')
    if grant_test or packaged:
        environment.update(NODE_ENV='production')
        environment.pop('POSTA_TEST_SLICE', None)
    with subprocess.Popen(sys.argv[1:], pass_fds=passed, env=environment) as worker:
        try:
            for fd in passed:
                os.close(fd)
            def check_pair():
                for fd, key in ((6, 'scopeInode'), (34, 'coordinatorInode')):
                    if os.stat(f'/proc/{worker.pid}/fd/{fd}').st_ino != identity[key]:
                        raise RuntimeError('worker descriptor drift')
            check_pair()
            if refuse_v5:
                if supervisor.recv(4097) != b'':
                    raise RuntimeError('a refused V5 launch must not use FD6')
                refused = True
            else:
                respond()
            watched = [monitor, supervisor, sender] + ([bridge] if bridge else [])
            if limiter:
                watched.append(limiter)
            while True:
                if refused and limiter in watched:
                    watched.remove(limiter)
                ready, _, _ = select.select(watched, [], [], 0.05)
                if limiter in ready:
                    check_pair()
                    watched.remove(limiter)
                    with limiter:
                        if ordinary:
                            from scripts.posta_owner_login_limiter import serve_once
                            serve_once(limiter, limit_path)
                        else:
                            owner.charge_http_login(identity, selection)
                    continue
                if bridge in ready:
                    check_pair()
                    if revoke_read:
                        if bridge.readline(8) != b'revoke\n':
                            raise RuntimeError('unexpected lab request')
                        supervisor.shutdown(socket.SHUT_WR)
                        watched.remove(bridge)
                        continue
                    authorize()
                    continue
                if monitor in ready and not monitor.recv(1):
                    break
                if supervisor in ready:
                    if not supervisor.recv(1, socket.MSG_PEEK):
                        break
                    if not write:
                        raise RuntimeError('unexpected write')
                    check_pair()
                    respond()
                    continue
                if sender in ready and not sender.recv(1) and worker.wait(timeout=0.5) == 0:
                    break
                if ready:
                    raise RuntimeError('unexpected command')
                try:
                    check_pair()
                except OSError as error:
                    # /proc can lose the task, its FD directory, or permission
                    # to follow a task link during exit. Only a successful
                    # worker exit *and* monitor EOF end the idle poll. Never
                    # tolerate a failed inspection on an RPC or FD6 command.
                    if error.errno not in (errno.ENOENT, errno.ESRCH, errno.EACCES):
                        raise
                    if worker.wait(timeout=0.5) != 0 or monitor.recv(1, socket.MSG_DONTWAIT) != b'':
                        raise
                    break
                if not refused:
                    owner.check(identity, selection)
            if (uncharged or ordinary) and not refused:
                raise RuntimeError('expected begin refusal did not happen')
            owner.close()
            if ledger:
                ledger.close()
            if bridge:
                bridge.close()
            supervisor.close()
            if worker.wait(timeout=10) != 0:
                raise RuntimeError('worker failed')
        finally:
            if worker.poll() is None:
                worker.kill()


if __name__ == '__main__':
    main()
