"""Bind a V3 owner operation to its exact V2 reserve before releasing the RPC.

Use the same exclusive, private ledger directory. A crash between the V2
prepare and the seal leaves an unusable reserve, never an authorized send.
A seal authenticates a prior request, not freshness or an external result.
"""
import hashlib
import hmac
import json
import os
import stat

from scripts.posta_supervisor_owner_dispatch import OwnerLedgerDispatch
from scripts.posta_supervisor_owner_revision import _require


def _canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True,
                      allow_nan=False).encode('ascii')


class BoundOwnerLedgerDispatch(OwnerLedgerDispatch):
    """Private FD6 supervisor path. Never accept a key, file or binding via RPC."""

    def __init__(self, capability, v2, ledger):
        self._sealed = False
        super().__init__(capability, v2, ledger)
        try:
            op, uuid, digest, kind, action = capability._pins
            if capability._session._mode == 'recovery':
                # All recovery paths in this profile are limited to login.
                kind, action = 'auth-session', 'auth.login'
            self._binding = dict(operationId=op, operationUuid=uuid, requestDigest=digest,
                                 operationKind=kind, action=action,
                                 selectionSha256=capability._session._selection_hash)
            # Match the authority namespace. Login and logout can share a
            # caller UUID, while review and approve share one authority ID.
            label = _canonical([ledger.anchor_digest, op])
            self._name = '.owner-' + hashlib.sha256(label).hexdigest()
            if capability._session._mode == 'recovery':
                self._sealed = True
                self._check_ledger()
        except BaseException:
            capability._session.close()
            raise

    def _expected(self):
        ledger = self._ledger
        reservations = [e for e in ledger.entries if e['method'] == 'reserve'
                        and e['payload']['operationId'] == self._binding['operationId']]
        _require(len(reservations) == 1)
        entry = reservations[0]
        _require(entry['payload'] == self._cap._base and entry['adoptionOf'] is None
                 and entry['identity'] == self._cap._authority)
        body = dict(protocol='POSTA_OWNER_RESERVE_V1', anchorDigest=ledger.anchor_digest,
                    binding=self._binding, sequence=entry['sequence'], reserveDigest=entry['requestDigest'])
        mac = hmac.new(ledger.key, b'posta/owner-reserve/v1\0' + _canonical(body), hashlib.sha256)
        return _canonical(dict(body=body, mac=mac.hexdigest()))

    def _seal(self, create=False):
        expected = self._expected()
        parent = self._ledger.path.parent
        directory = os.open(parent, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_DIRECTORY)
        try:
            self._ledger._validate_directory()
            _require(os.path.samestat(parent.lstat(), os.fstat(directory)))
            flags = os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK
            flags |= (os.O_WRONLY | os.O_CREAT | os.O_EXCL) if create else os.O_RDONLY
            fd = os.open(self._name, flags, 0o400, dir_fd=directory)
            try:
                if create:
                    _require(os.write(fd, expected) == len(expected))
                    os.fsync(fd)
                    os.fsync(directory)
                info = os.fstat(fd)
                _require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o400
                         and info.st_uid == os.geteuid() and info.st_gid == os.getegid()
                         and info.st_nlink == 1 and info.st_size == len(expected))
                if not create:
                    _require(hmac.compare_digest(os.read(fd, len(expected) + 1), expected))
                _require(os.path.samestat(info, os.stat(self._name, dir_fd=directory, follow_symlinks=False))
                         and os.path.samestat(parent.lstat(), os.fstat(directory)))
            finally:
                os.close(fd)
        except OSError:
            raise RuntimeError('owner binding unavailable') from None
        finally:
            os.close(directory)

    def _check_ledger(self, *, advanced=False):
        super()._check_ledger(advanced=advanced)
        if self._sealed:
            self._seal()

    def authorize(self, method, body, identity, selection):
        try:
            _require(self._sealed or method == 'reserve')
            if not self._sealed:
                # Reject a collision (including a dangling symlink) before
                # prepare could leave an undispatched mutation in the ledger.
                self._check_ledger()
                try:
                    (self._ledger.path.parent / self._name).lstat()
                except FileNotFoundError:
                    pass
                else:
                    raise RuntimeError('owner binding already exists')
            allowed = super().authorize(method, body, identity, selection)
            if not self._sealed:
                self._seal(create=True)
                self._sealed = True
            self._check_ledger()
            self._cap._session.check(identity, selection)
            return allowed
        except BaseException:
            self._cap._session.close()
            raise
