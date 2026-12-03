#!/usr/bin/python3
"""Read-only Linux kernel clock evidence for the pinned supervisor.

No time adjustment is requested. Kernel flags/error estimates are host evidence,
not an independent assertion of external UTC accuracy.
"""
import ctypes
import os
from pathlib import Path
import platform
import re
import sys
import time

STA_UNSYNC = 0x0040
STA_CLOCKERR = 0x1000
MAX_AGE_NS = 60_000_000_000
BOOT = '/proc/sys/kernel/random/boot_id'


class _Timeval(ctypes.Structure):
    _fields_ = [('seconds', ctypes.c_long), ('microseconds', ctypes.c_long)]


class _Timex(ctypes.Structure):
    # Linux UAPI struct timex, native 64-bit ABI. modes stays zero.
    _fields_ = [
        ('modes', ctypes.c_uint), ('offset', ctypes.c_long), ('freq', ctypes.c_long),
        ('maxerror', ctypes.c_long), ('esterror', ctypes.c_long), ('status', ctypes.c_int),
        ('constant', ctypes.c_long), ('precision', ctypes.c_long), ('tolerance', ctypes.c_long),
        ('time', _Timeval), ('tick', ctypes.c_long), ('ppsfreq', ctypes.c_long),
        ('jitter', ctypes.c_long), ('shift', ctypes.c_int), ('stabil', ctypes.c_long),
        ('jitcnt', ctypes.c_long), ('calcnt', ctypes.c_long), ('errcnt', ctypes.c_long),
        ('stbcnt', ctypes.c_long), ('tai', ctypes.c_int), ('padding', ctypes.c_int * 11),
    ]


def _fail():
    raise RuntimeError('supervisor clock unavailable')


def _boot_id():
    value = Path(BOOT).read_text(encoding='ascii').strip()
    if re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', value) is None:
        _fail()
    return value


def _kernel_query():
    if (sys.platform != 'linux' or os.geteuid() != 0 or ctypes.sizeof(ctypes.c_long) != 8
            or platform.machine() not in ('x86_64', 'aarch64') or ctypes.sizeof(_Timex) != 208):
        _fail()
    libc = ctypes.CDLL(None, use_errno=True)
    query = libc.adjtimex
    query.argtypes = [ctypes.POINTER(_Timex)]
    query.restype = ctypes.c_int
    value = _Timex()
    state = query(ctypes.byref(value))
    if (state not in (0, 1, 2, 3, 4) or value.modes != 0
            or value.status & (STA_UNSYNC | STA_CLOCKERR)
            or value.maxerror < 0 or value.esterror < 0 or value.esterror > value.maxerror):
        _fail()
    return state, value.status, value.maxerror * 1000


class KernelClock:
    """A boot-bound sampler; discontinuity permanently invalidates this object."""
    def __init__(self):
        self.boot_id = _boot_id()
        self.previous = None
        self.closed = False

    def sample(self):
        if self.closed:
            _fail()
        try:
            if _boot_id() != self.boot_id:
                _fail()
            before = time.monotonic_ns()
            state, status, error = _kernel_query()
            wall = time.time_ns()
            after = time.monotonic_ns()
            if (not all(type(v) is int for v in (before, after, wall, error))
                    or before < 0 or after < before or wall <= 0 or after - before >= MAX_AGE_NS):
                _fail()
            error += after - before
            lower, upper = wall - error, wall + error
            if lower <= 0 or _boot_id() != self.boot_id:
                _fail()
            if self.previous is not None:
                old_wall, old_mono, old_error = self.previous
                elapsed = after - old_mono
                if (elapsed < 0 or wall < old_wall
                        or abs((wall - old_wall) - elapsed) > old_error + error):
                    _fail()
            self.previous = (wall, after, error)
            return {'source': 'linux-adjtimex', 'bootId': self.boot_id,
                    'kernelState': state, 'kernelStatus': status,
                    'realtimeNs': str(wall), 'monotonicNs': str(after),
                    'maxErrorNs': str(error), 'lowerNs': str(lower), 'upperNs': str(upper)}
        except BaseException:
            self.closed = True
            raise
