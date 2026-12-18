"""Select the FD6 owner negotiation for an installation profile.

The launcher chooses the profile before the handoff; FD6 cannot. V5 exists only
on the charged HTTP login pair (FD9 limiter) and grants auth.login.v5 alone.
Every other combination is refused. No grant here allows write or send.
"""
import os

from scripts.posta_supervisor_owner_revision import OwnerRevisionWriteNegotiation, _require

V4 = 'owner-session-v4'
V5 = 'owner-session-v5'


def select_owner_negotiation(profile, selection, *, clock_sampler, channel=None, limit_path=None):
    _require(type(profile) is str and profile in (V4, V5))
    if profile == V4:
        # The V4 pair has no limiter and its V5 login stays refused by the pair.
        _require(channel is None and limit_path is None)
        return OwnerRevisionWriteNegotiation(selection, mode='normal', clock_sampler=clock_sampler)
    _require(callable(getattr(channel, 'fileno', None)) and isinstance(limit_path, (str, bytes, os.PathLike))
             and os.fsdecode(limit_path) != '')
    return OwnerRevisionWriteNegotiation.for_http_login(
        selection, clock_sampler=clock_sampler, channel=channel, limit_path=limit_path, v5_only=True)
