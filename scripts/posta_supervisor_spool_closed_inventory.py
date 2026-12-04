"""Unselected, fail-closed comparison primitive for V5 FD role snapshots.

The caller must supply a reviewed, complete, phase-specific table. This
module does not discover roles, pin processes, select a release or grant scope.
"""

from collections import Counter
import re


FIELDS = frozenset({'fd', 'kind', 'device', 'inode', 'flagsOctal', 'epollWatchFds'})
IDENTITY_FIELDS = FIELDS - {'fd', 'epollWatchFds'}
ROLE_FIELDS = IDENTITY_FIELDS | {'fd', 'role', 'epollWatchRoles'}
KINDS = frozenset({'socket', 'pipe', 'regular', 'character', 'directory',
                   'anon:eventfd', 'anon:eventpoll'})
OCTAL = re.compile(r'[0-7]+\Z', re.ASCII)


class InventoryUnavailable(RuntimeError):
    pass


def _row(value, *, expected):
    fields = ROLE_FIELDS if expected else FIELDS
    if type(value) is not dict or set(value) != fields:
        raise InventoryUnavailable('FD inventory schema unavailable')
    if expected and not _valid_role(value['role']):
        raise InventoryUnavailable('FD role unavailable')
    fd = value['fd']
    if (fd is not None or not expected) and (type(fd) is not int or fd < 0):
        raise InventoryUnavailable('FD number unavailable')
    if type(value['kind']) is not str or value['kind'] not in KINDS:
        raise InventoryUnavailable('FD kind unavailable')
    if any(type(value[key]) is not int or value[key] < 0 for key in ('device', 'inode')):
        raise InventoryUnavailable('FD identity unavailable')
    flags = value['flagsOctal']
    if type(flags) is not str or OCTAL.fullmatch(flags) is None or flags != format(int(flags, 8), 'o'):
        raise InventoryUnavailable('FD flags unavailable')
    watches = value['epollWatchRoles' if expected else 'epollWatchFds']
    if type(watches) is not list:
        raise InventoryUnavailable('FD watch set unavailable')
    if expected and any(not _valid_role(item) for item in watches):
        raise InventoryUnavailable('FD watch set unavailable')
    if not expected and any(type(item) is not int or item < 0 for item in watches):
        raise InventoryUnavailable('FD watch set unavailable')
    if watches != sorted(set(watches)):
        raise InventoryUnavailable('FD watch set unavailable')
    if value['kind'] != 'anon:eventpoll' and watches:
        raise InventoryUnavailable('unexpected FD watches')


def _valid_role(value):
    return type(value) is str and 0 < len(value) <= 80 and value.isascii() and value.isidentifier()


def _signature(value):
    return tuple((key, value[key]) for key in sorted(IDENTITY_FIELDS))


def compare_exact_inventory(observed, expected):
    """Require one-to-one equality, including number unless a role declares it dynamic.

    Dynamic number means only the integer slot may vary. Type, flags and
    identity remain exact; eventpoll watch targets resolve to reviewed roles
    in the same complete snapshot. There are no wildcards or learned roles.
    A successful comparison is not a V5 process verifier.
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

    # A duplicated socket inode is an unapproved second holder, even when its
    # numeric FD and policy role are distinct. Other classes require their own
    # reviewed alias policy; this unselected primitive makes no such claim.
    sockets = [(row['device'], row['inode']) for row in observed if row['kind'] == 'socket']
    if len(set(sockets)) != len(sockets):
        raise InventoryUnavailable('socket endpoint alias')

    # Fixed slots are removed first so a dynamic role cannot consume them.
    remaining = {row['fd']: row for row in observed}
    assigned = {}
    for role in expected:
        fd = role['fd']
        if fd is None:
            continue
        item = remaining.pop(fd, None)
        if item is None or _signature(item) != _signature(role):
            raise InventoryUnavailable('fixed FD role mismatch')
        assigned[role['role']] = item

    dynamic = Counter(_signature(role) for role in expected if role['fd'] is None)
    if any(count != 1 for count in dynamic.values()):
        raise InventoryUnavailable('ambiguous dynamic FD roles')
    actual = Counter(_signature(item) for item in remaining.values())
    if actual != dynamic:
        raise InventoryUnavailable('dynamic FD role mismatch')
    dynamic_roles = {_signature(role): role['role'] for role in expected if role['fd'] is None}
    for item in remaining.values():
        assigned[dynamic_roles[_signature(item)]] = item

    roles_by_fd = {item['fd']: role for role, item in assigned.items()}
    for role in expected:
        item = assigned[role['role']]
        watched = item['epollWatchFds']
        if any(fd not in roles_by_fd or fd == item['fd'] for fd in watched):
            raise InventoryUnavailable('epoll watch target unavailable')
        if sorted(roles_by_fd[fd] for fd in watched) != role['epollWatchRoles']:
            raise InventoryUnavailable('epoll watch role mismatch')
