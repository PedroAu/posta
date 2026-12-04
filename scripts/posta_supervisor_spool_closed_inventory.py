"""Unselected, fail-closed comparison primitive for V5 FD role snapshots.

The caller must supply a reviewed, complete, phase-specific table. This
module does not discover roles, pin processes, select a release or grant scope.
"""

from collections import Counter
import re


FIELDS = frozenset({'fd', 'kind', 'device', 'inode', 'flagsOctal', 'epollWatchFds'})
ROLE_FIELDS = FIELDS | {'role'}
KINDS = frozenset({'socket', 'pipe', 'regular', 'character', 'directory',
                   'anon:eventfd', 'anon:eventpoll'})
OCTAL = re.compile(r'[0-7]+\Z', re.ASCII)


class InventoryUnavailable(RuntimeError):
    pass


def _row(value, *, expected):
    fields = ROLE_FIELDS if expected else FIELDS
    if type(value) is not dict or set(value) != fields:
        raise InventoryUnavailable('FD inventory schema unavailable')
    if expected and (type(value['role']) is not str or not value['role']
                     or len(value['role']) > 80 or not value['role'].isascii()):
        raise InventoryUnavailable('FD role unavailable')
    fd = value['fd']
    if (fd is not None or not expected) and (type(fd) is not int or fd < 0):
        raise InventoryUnavailable('FD number unavailable')
    if type(value['kind']) is not str or value['kind'] not in KINDS:
        raise InventoryUnavailable('FD kind unavailable')
    if any(type(value[key]) is not int or value[key] < 0 for key in ('device', 'inode')):
        raise InventoryUnavailable('FD identity unavailable')
    flags = value['flagsOctal']
    if type(flags) is not str or OCTAL.fullmatch(flags) is None:
        raise InventoryUnavailable('FD flags unavailable')
    watches = value['epollWatchFds']
    if (type(watches) is not list or any(type(item) is not int or item < 0 for item in watches)
            or watches != sorted(set(watches))):
        raise InventoryUnavailable('FD watch set unavailable')
    if value['kind'] != 'anon:eventpoll' and watches:
        raise InventoryUnavailable('unexpected FD watches')


def compare_exact_inventory(observed, expected):
    """Require one-to-one equality, including number unless a role declares it dynamic.

    Dynamic number means only the integer slot may vary. Type, flags,
    identity and watch relationships remain exact. There are no wildcards or
    learned roles. A successful comparison is not a V5 process verifier.
    """
    if type(observed) is not list or type(expected) is not list or not expected:
        raise InventoryUnavailable('FD inventory unavailable')
    for row in observed:
        _row(row, expected=False)
    for row in expected:
        _row(row, expected=True)
    if len({row['fd'] for row in observed}) != len(observed):
        raise InventoryUnavailable('duplicate observed FD')
    if len({row['role'] for row in expected}) != len(expected):
        raise InventoryUnavailable('duplicate FD role')
    if len(observed) != len(expected):
        raise InventoryUnavailable('FD count changed')

    # Fixed slots are removed first so a dynamic role cannot consume them.
    remaining = {row['fd']: row for row in observed}
    for role in expected:
        fd = role['fd']
        if fd is None:
            continue
        item = remaining.pop(fd, None)
        if item is None or item != {key: role[key] for key in FIELDS}:
            raise InventoryUnavailable('fixed FD role mismatch')

    dynamic = Counter(tuple((key, _freeze(role[key])) for key in sorted(FIELDS - {'fd'}))
                      for role in expected if role['fd'] is None)
    if any(count != 1 for count in dynamic.values()):
        raise InventoryUnavailable('ambiguous dynamic FD roles')
    actual = Counter(tuple((key, _freeze(item[key])) for key in sorted(FIELDS - {'fd'}))
                     for item in remaining.values())
    if actual != dynamic:
        raise InventoryUnavailable('dynamic FD role mismatch')


def _freeze(value):
    return tuple(value) if type(value) is list else value
