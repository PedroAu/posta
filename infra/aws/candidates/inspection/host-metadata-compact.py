"""Pure projection of the reviewed metadata collector; no host I/O here.

Fixed section budgets preserve independent sections on overflow. Listings are
explicitly partial: counts describe observed records, never the whole host.
"""
import json
from collections import Counter

PROCESS_COLUMNS = ['pid', 'start_tick', 'ppid', 'uid', 'gid', 'executable_class',
                   'network_namespace', 'database_fds', 'wal_fds', 'shm_fds']
UNIT_COLUMNS = ['load', 'installed', 'active', 'sub', 'unit_file', 'main_pid', 'cgroup_reported']
PROCESS_LIMIT = 12
CONTAINER_LIMIT = 8
CLASSES = ('node', 'docker', 'dockerd', 'containerd', 'caddy', 'python3', 'other')


def byte_size(value):
    return len(json.dumps(value, separators=(',', ':'), ensure_ascii=True).encode())


def section(value, budget):
    size = byte_size(value)
    if size > budget:
        return {'value': None, 'reason': 'section_output_budget', 'observedBytes': size,
                'budgetBytes': budget, 'complete': False}
    return {'value': value, 'reason': None, 'bytes': size}


def processes(report):
    observed = report.get('processes', {})
    rows = observed.get('value')
    if not isinstance(rows, list):
        return {'rows': [], 'observedRecords': None, 'visibilityReason': observed.get('reason'),
                'completeHostInventory': False}
    unit_pids = {x['value'].get('main_pid') for x in report.get('units', {}).values()
                 if isinstance(x.get('value'), dict)} - {None, 0}
    containers = report.get('containers', {}).get('value')
    container_pids = {x['pid'] for x in containers} if isinstance(containers, list) else set()
    def priority(row):
        if row.get('matching_fds'): return 0
        if row.get('pid') in unit_pids: return 1
        if row.get('pid') in container_pids: return 2
        if row.get('executable_class') in CLASSES[:-1]: return 3
        return 4
    relevant = sorted((row for row in rows if priority(row) < 4),
                      key=lambda row: (priority(row), row['pid']))
    selected = relevant[:PROCESS_LIMIT]
    table = []
    for row in selected:
        counts = Counter(x['resource'] for x in row.get('matching_fds', []))
        table.append([row.get(k) for k in PROCESS_COLUMNS[:7]] +
                     [counts[label] for label in ('database', 'wal', 'shm')])
    classes = Counter(row.get('executable_class') for row in rows)
    return {'columns': PROCESS_COLUMNS, 'rows': table,
            'observedRecords': len(rows), 'observedRelevantRecords': len(relevant),
            'omittedRelevantRecords': max(0, len(relevant)-len(selected)),
            'omittedDatabaseMatchProcesses': sum(bool(row.get('matching_fds')) for row in relevant[PROCESS_LIMIT:]),
            'notListedUnrelatedRecords': len(rows)-len(relevant),
            'observedClassCounts': {key: classes[key] for key in CLASSES},
            'observedUnknownClassCount': classes[None],
            'visibilityReason': observed.get('reason'),
            'unavailableObservations': observed.get('unavailable_observations'),
            'unavailableByKind': observed.get('unavailable_by_kind'),
            'completeHostInventory': False}


def project(raw):
    reports = raw['reports']
    primary = next(iter(reports.values()))
    units = {}
    for name, item in primary['units'].items():
        value = item.get('value')
        units[name] = {'row': [value.get(k) for k in UNIT_COLUMNS] if isinstance(value, dict) else None,
                       'reason': item.get('reason')}
    original_containers = primary['containers']
    containers = original_containers.get('value')
    container_section = {'columns': ['id', 'pid', 'restart_policy'],
                         'rows': [[row.get(k) for k in ('id', 'pid', 'restart_policy')]
                                  for row in containers[:CONTAINER_LIMIT]] if isinstance(containers, list) else [],
                         'observedCount': len(containers) if isinstance(containers, list) else None,
                         'omittedCount': max(0, len(containers)-CONTAINER_LIMIT) if isinstance(containers, list) else None,
                         'visibilityReason': original_containers.get('reason'),
                         'unavailableCount': original_containers.get('unavailable_count')}
    shared = ('units', 'containers', 'backup_execution', 'ports', 'boot_identity')
    changed = [k for k in shared if any(report.get(k) != primary.get(k) for report in reports.values())]
    sections = {
        'publicSelectionClaims': section(raw['publicMaterials'], 4200),
        'units': section({'columns': UNIT_COLUMNS, 'items': units}, 3200),
        'databaseFiles': section({path: {'files': report['files'], 'mount': report['mount'],
                                       'bootIdentity': report['boot_identity']} for path, report in reports.items()}, 2500),
        'processes': {path: section(processes(report), 2800) for path, report in reports.items()},
        'containers': section(container_section, 1300),
        'clock': section(raw['clock'], 700),
        'backupMetadata': section(primary['backup_execution'], 600),
        'ports': section(primary['ports'], 250),
    }
    result = {'protocol': 'POSTA_HOST_METADATA_COMPACT_V2', 'checkedAtUnix': raw['checkedAtUnix'],
              'ready': False, 'sections': sections, 'sharedMetadataChangedBetweenScans': changed,
              'unprojectedBytes': byte_size(raw),
              'unprojectedSectionBytes': {path: {key: byte_size(report.get(key)) for key in
                  ('processes', 'units', 'containers', 'files')} for path, report in reports.items()},
              'currentDatabaseHead': raw['currentDatabaseHead'],
              'currentDatabaseSchema': raw['currentDatabaseSchema'],
              'authenticatedAuthorityHead': raw['authenticatedAuthorityHead'],
              'backupRestoreVerified': False,
              'limits': {'processRowsPerDatabase': PROCESS_LIMIT, 'containerRows': CONTAINER_LIMIT,
                         'publicSelectionBytes': 4200,
                         'stdoutBytes': 20000, 'selectionIsCurrentHead': False}}
    result['overflowSections'] = [k for k, v in sections.items() if k != 'processes' and v.get('reason')]
    result['overflowSections'] += ['processes:'+p for p, v in sections['processes'].items() if v.get('reason')]
    if byte_size(result) > 20000:
        # This is an explicit projection failure, never silent truncation.
        raise ValueError('compact projection budget invariant')
    return result
