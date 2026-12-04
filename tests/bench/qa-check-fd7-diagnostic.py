#!/usr/bin/env python3
"""Independent structural check of one closed AC9 diagnostic JSON result."""
import collections
import json
import re
import sys
from pathlib import Path


def check(path):
    result = json.loads(Path(path).read_text())
    assert result['count'] in (3, 129)
    assert result['completed'] and not result['timedOut'] and result['failure'] is None
    assert result['externalMessagesSent'] == 0 and result['ac9Accepted'] is False
    assert result['processSeparationVerified']
    assert result['metrics']['commits']['schedule'] == (5 if result['count'] == 3 else 7)
    assert result['metrics']['commits']['other'] == 4
    assert result['diagnosticValid'] is True
    assert {row['role'] for row in result['diagnosticStates']} == {'application', 'coordinator'}
    assert len(result['diagnosticStates']) == 2
    assert all(row['ok'] is True and row['reason'] is None for row in result['diagnosticStates'])

    allowed = {'event', 'phase', 'role', 'direction', 'sequence', 'operation',
               'operationDigest', 'status', 'startedAtMs', 'endedAtMs',
               'durationMs', 'observedHead', 'headSource', 'elapsedMs'}
    known_operations = {'auth.inspect', 'intake.unsubscribe.inspect',
                        'queue.control', 'queue.report', 'queue.result',
                        'schedule.inspect'}
    phases = result['fd7Phases']
    assert len(phases) == 80
    by_sequence = collections.defaultdict(list)
    for phase in phases:
        assert set(phase) == allowed
        assert phase['event'] == 'fd7-phase' and phase['phase'] == 'fd7'
        assert phase['operation'] in known_operations
        assert re.fullmatch(r'[0-9a-f]{64}', phase['operationDigest'])
        assert phase['startedAtMs'] <= phase['endedAtMs']
        assert phase['role'] in ('application', 'coordinator')
        assert phase['direction'] in ('read', 'write')
        expected_source = ('driver-monitor' if phase['role'] == 'application'
                           else 'coordinator-observation')
        assert phase['headSource'] == expected_source
        assert re.fullmatch(r'\d+', phase['observedHead'])
        by_sequence[phase['sequence']].append(phase)
    assert len(by_sequence) == 20
    for rows in by_sequence.values():
        assert len(rows) == 4
        assert {(row['role'], row['direction']) for row in rows} == {
            ('application', 'read'), ('application', 'write'),
            ('coordinator', 'read'), ('coordinator', 'write')}
        assert len({(row['operation'], row['operationDigest']) for row in rows}) == 1
        assert sorted(row['status'] is None for row in rows) == [False, False, True, True]

    phase_fields = {'event', 'phase', 'startedAtMs', 'endedAtMs', 'durationMs',
                    'step', 'kind', 'operationDigest', 'observedHead',
                    'headSource', 'remoteState', 'indexCount'}
    internal = result['schedulePhases']
    assert internal
    steps = collections.defaultdict(list)
    for row in internal:
        assert set(row).issubset(phase_fields)
        assert row['event'] == 'schedule-phase'
        assert row['phase'] in {'selection-read', 'observeHead', 'readset-roots',
                                'readset-catalog', 'readset-materialization',
                                'step-prepare', 'step-execute-inclusive'}
        assert row['startedAtMs'] <= row['endedAtMs']
        assert row['durationMs'] >= 0
        if 'operationDigest' in row:
            assert re.fullmatch(r'[0-9a-f]{64}', row['operationDigest'])
        if row['phase'] == 'observeHead':
            assert row['headSource'] == 'pre-observation-read'
            assert row['remoteState'] == 'CONFIRMED'
        if row['phase'] in ('step-prepare', 'step-execute-inclusive'):
            steps[row['step']].append(row)
    for step in (('initial', 'publish', 'batch') if result['count'] == 129
                 else ('initial', 'publish')):
        assert {row['phase'] for row in steps[step]} == {
            'step-prepare', 'step-execute-inclusive'}
        assert len({row['operationDigest'] for row in steps[step]}) == 1
    assert any(row['phase'] == 'readset-materialization' for row in internal)

    probes = {row['name']: row for row in result['probes']}
    for name, status in (('unsubscribe', 404), ('feedback', 503)):
        assert probes[name]['implemented'] is False
        samples = [row for row in result['samples'] if row['name'] == name]
        assert len(samples) == 2
        assert all(row['status'] == status and row['error'] is None
                   and row['classification'] == 'ingress-absent'
                   and row['headSource'] == 'driver-monitor' for row in samples)

    raw = Path(path).read_text()
    for sensitive in ('fixture-session', 'synthetic-nonexistent-token',
                      '"payload"', '"frame"', '"contact"', '"token"',
                      '"operationId"', '@'):
        assert sensitive not in raw
    assert not re.search(r'(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-'
                         r'[0-9a-f]{4}-[0-9a-f]{12}\b', raw)
    print(f'{result["count"]} contacts: 80 FD7 events, 20 complete sequences, '
          'strict metadata fields, ingress absent, closed fixture PASS')


if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit('usage: qa-check-fd7-diagnostic.py result.json')
    check(sys.argv[1])
