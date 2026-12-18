"""Select the FD6 owner negotiation for an installation profile.

The launcher chooses the profile before the handoff; FD6 cannot. V5 exists only
on the charged HTTP login pair (FD9 limiter) and grants auth.login.v5 alone.
Every other combination is refused. No grant here allows write or send.
"""
import hashlib
import json
import os
import stat

from scripts.posta_supervisor_owner_revision import OwnerRevisionWriteNegotiation, _require

V4 = 'owner-session-v4'
V5 = 'owner-session-v5'

# Mirrors main-checkpoint-v2-anchor.mjs (fields) and owner-session-profile.mjs.
# The key order is part of the canonical bytes, so it is fixed here, not parsed.
_BASE = ('protocol', 'installationId', 'tenantId', 'storeId', 'generationId', 'epochId', 'policyVersion',
         'mainPath', 'mainDev', 'mainIno', 'integrityKeySha256', 'genesis', 'maxRows', 'maxBytes',
         'maxJournalEntries', 'ownerEmail', 'checkpoint')
_GENESIS = ('position', 'version', 'commitment', 'snapshot')
_CHECKPOINT = ('protocol', 'genesisRoot', 'schemaHash', 'indexCatalogHash', 'migrationSealSha256',
               'migrationLinkSha256')
_ANCHORS = {
    'POSTA_INTAKE_MAIN_ANCHOR_V4': (V4, _BASE + ('authFingerprintKeyId', 'authFingerprintKeySha256')),
    'POSTA_INTAKE_MAIN_ANCHOR_V5': (V5, _BASE + ('sessionProfile', 'issueKeyId', 'issueKeySha256',
                                                  'lookupKeyId', 'lookupKeySha256')),
}
_V5_SESSION_PROFILE = 'owner-ref-v1'
_MAX_ANCHOR = 16384
_MAX_SAFE = 2**53 - 1


def _object(pairs):
    keys = [key for key, _ in pairs]
    _require(len(set(keys)) == len(keys))
    return dict(pairs)


def _reject(_):
    raise RuntimeError('owner revision negotiation unavailable')


def _walk(value):
    # Only ASCII strings and safe integers encode identically in Node and Python.
    if type(value) is dict:
        for key, item in value.items():
            _require(key.isascii())
            _walk(item)
    else:
        _require((type(value) is str and value.isascii()) or (type(value) is int and 0 <= value <= _MAX_SAFE))


def canonical_owner_anchor_bytes(anchor):
    """Encode a V4 or V5 anchor exactly like Node JSON.stringify(anchor) + LF."""
    try:
        _require(type(anchor) is dict and type(anchor.get('protocol')) is str
                 and anchor['protocol'] in _ANCHORS)
        names = _ANCHORS[anchor['protocol']][1]
        _require(tuple(anchor) == names and type(anchor['genesis']) is dict
                 and tuple(anchor['genesis']) == _GENESIS and type(anchor['checkpoint']) is dict
                 and tuple(anchor['checkpoint']) == _CHECKPOINT)
        _walk(anchor)
        return (json.dumps(anchor, separators=(',', ':'), ensure_ascii=False) + '\n').encode('ascii')
    except (UnicodeError, ValueError, TypeError, RecursionError, AttributeError) as error:
        raise RuntimeError('owner revision negotiation unavailable') from error


def select_owner_profile_from_anchor(anchor_bytes, selection):
    """Derive V4 or V5 from the pinned anchor; the caller cannot name the profile.

    The anchor must be the canonical bytes whose SHA-256 the live selection
    carries as archive.anchorSha256. Anything else is refused.
    """
    try:
        _require(type(anchor_bytes) is bytes and 0 < len(anchor_bytes) <= _MAX_ANCHOR
                 and type(selection) is dict and type(selection.get('archive')) is dict)
        pinned = selection['archive'].get('anchorSha256')
        _require(type(pinned) is str and hashlib.sha256(anchor_bytes).hexdigest() == pinned)
        anchor = json.loads(anchor_bytes.decode('ascii'), object_pairs_hook=_object,
                            parse_float=_reject, parse_constant=_reject)
        _require(canonical_owner_anchor_bytes(anchor) == anchor_bytes)
        profile = _ANCHORS[anchor['protocol']][0]
        _require(profile == V4 or anchor['sessionProfile'] == _V5_SESSION_PROFILE)
        return profile
    except (UnicodeError, ValueError, TypeError, RecursionError, KeyError) as error:
        raise RuntimeError('owner revision negotiation unavailable') from error


def _limit_pair(channel, limit_path):
    """Return the open socket channel and a non-empty path, or refuse."""
    try:
        _require(callable(getattr(channel, 'fileno', None)))
        _require(stat.S_ISSOCK(os.fstat(channel.fileno()).st_mode))
        _require(isinstance(limit_path, (str, bytes, os.PathLike)))
        path = os.fsdecode(limit_path)
        _require(path != '' and '\0' not in path)
    except (OSError, ValueError, TypeError, OverflowError) as error:
        raise RuntimeError('owner revision negotiation unavailable') from error
    return channel, limit_path


def select_owner_negotiation(profile, selection, *, clock_sampler, channel=None, limit_path=None,
                             anchor_bytes=None):
    _require(type(profile) is str and profile in (V4, V5))
    if anchor_bytes is not None:
        # A caller-chosen profile must still match the pinned anchor.
        _require(select_owner_profile_from_anchor(anchor_bytes, selection) == profile)
    if profile == V4:
        # The V4 pair has no limiter and its V5 login stays refused by the pair.
        _require(channel is None and limit_path is None)
        return OwnerRevisionWriteNegotiation(selection, mode='normal', clock_sampler=clock_sampler)
    channel, limit_path = _limit_pair(channel, limit_path)
    return OwnerRevisionWriteNegotiation.for_http_login(
        selection, clock_sampler=clock_sampler, channel=channel, limit_path=limit_path, v5_only=True)
