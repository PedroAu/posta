#!/usr/bin/env python3
"""Independent artifact oracle for the closed Story 1.2.2 AC2 phase slice."""
import collections
import json
import math
import re
import sys
from pathlib import Path


BASE = {'event', 'phase', 'startedAtMs', 'endedAtMs', 'durationMs',
        'observedHead', 'headSource'}
FIELDS = {
    'selection-read': BASE,
    'observeHead': BASE | {'remoteState'},
    'readset-roots': BASE,
    'readset-catalog': BASE | {'indexCount'},
    'readset-materialization': BASE | {'step'},
    'step-prepare': BASE | {'step', 'operationDigest'},
    'step-execute-inclusive': BASE | {'step', 'kind', 'operationDigest'},
}
STEPS = {'compact-start', 'compact-page', 'compact-activate',
         'initial', 'batch', 'publish'}


def check(path):
    raw = Path(path).read_text()
    result = json.loads(raw)
    count = result['count']
    assert count in (3, 129)
    assert result['completed'] and not result['timedOut']
    assert result['diagnosticValid'] is True
    assert result['externalMessagesSent'] == 0 and result['ac9Accepted'] is False
    assert len(result['fd7Phases']) == 80
    assert len(result['diagnosticStates']) == 2
    assert all(row['ok'] is True for row in result['diagnosticStates'])

    rows = result['schedulePhases']
    counts = collections.Counter(row['phase'] for row in rows)
    steps_expected = result['metrics']['commits']['schedule']
    assert steps_expected == (5 if count == 3 else 7)
    assert set(counts) == set(FIELDS)
    assert counts['step-prepare'] == counts['step-execute-inclusive'] == steps_expected
    assert counts['readset-materialization'] == 4 * steps_expected
    selection_reads = counts['selection-read']
    assert selection_reads >= steps_expected
    assert all(counts[phase] == selection_reads for phase in
               ('observeHead', 'readset-roots', 'readset-catalog'))
    assert len(rows) == 4 * selection_reads + 6 * steps_expected
    by_step = collections.defaultdict(lambda: collections.defaultdict(list))
    for row in rows:
        phase = row['phase']
        assert set(row) == FIELDS[phase]
        assert row['event'] == 'schedule-phase'
        start, end, duration = (row[key] for key in
                                ('startedAtMs', 'endedAtMs', 'durationMs'))
        assert all(isinstance(x, (int, float)) and math.isfinite(x)
                   for x in (start, end, duration))
        assert start <= end and duration >= 0
        assert abs((end - start) - duration) <= 0.002
        if phase == 'readset-materialization':
            assert row['observedHead'] is None
            assert row['headSource'] == 'transaction-read'
        else:
            assert re.fullmatch(r'\d+', row['observedHead'])
            source = ('pre-observation-read' if phase == 'observeHead'
                      else 'post-execute-observation' if phase == 'step-execute-inclusive'
                      else 'transaction-read')
            assert row['headSource'] == source
        if phase == 'observeHead':
            assert row['remoteState'] == 'CONFIRMED'
        if phase == 'readset-catalog':
            assert row['indexCount'] == 55
        if 'step' in row:
            assert row['step'] in STEPS
            by_step[row['step']][phase].append(row)
        if 'operationDigest' in row:
            assert re.fullmatch(r'[0-9a-f]{64}', row['operationDigest'])
        if phase == 'step-execute-inclusive':
            assert row['kind'] == ('schedule-publish' if row['step'] == 'publish'
                                   else 'schedule-stage')
    assert set(by_step) == (STEPS if count == 129 else STEPS - {'batch'})
    for step, phases in by_step.items():
        prepare = phases['step-prepare']
        execute = phases['step-execute-inclusive']
        materialization = phases['readset-materialization']
        assert len(prepare) == len(execute)
        assert len(materialization) == 4 * len(prepare)
        assert [row['operationDigest'] for row in prepare] == [
            row['operationDigest'] for row in execute]
    assert len(result['samples']) == 16
    for name, status in (('unsubscribe', 404), ('feedback', 503)):
        probes = [row for row in result['samples'] if row['name'] == name]
        assert len(probes) == 2
        assert all(row['implemented'] is False and row['status'] == status
                   and row['classification'] == 'ingress-absent' for row in probes)
    for sensitive in ('fixture-session', 'synthetic-nonexistent-token',
                      '"payload"', '"frame"', '"contact"', '"token"',
                      '"operationId"', '@'):
        assert sensitive not in raw
    assert not re.search(r'(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-'
                         r'[0-9a-f]{4}-[0-9a-f]{12}\b', raw)
    print(f'{count} contacts: {len(rows)} internal phases and 80 FD7 events, '
          'exact metadata fields, step/digest/head pairing PASS')


if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit('usage: qa-check-schedule-ac2-phases.py result.json')
    check(sys.argv[1])
