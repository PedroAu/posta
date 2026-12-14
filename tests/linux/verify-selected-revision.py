"""Exercise selected revision and approval over the application's private netns.

The child keeps cookies and HTTP/CLI bodies local. Only synthetic identifiers
and aggregate assertions are returned to the root observer.
"""

from contextlib import closing
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
from urllib.parse import urlparse
from uuid import UUID


_CHILD = r'''
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from datetime import datetime, timezone
import json
import subprocess
import sys
from threading import Barrier

port, node, review_id, approve_id = sys.argv[1:]
origin = 'http://127.0.0.1:' + port
review, previous = json.loads(sys.stdin.buffer.read(8193))
base = '/api/campaigns/campaign'
review_path = base + '/revision-operations/' + review_id
approve_path = base + '/revision-operations/' + approve_id
unavailable = {'error': 'Operação indisponível.'}
conflict = {'error': 'Chave vinculada a outro pedido.', 'reason': 'request_conflict'}

def require(value):
    if not value:
        raise RuntimeError('selected revision fixture unavailable')

def http(method, path, token, body=None, extra_headers=None):
    headers = {'Origin': origin, 'Connection': 'close'}
    if token is not None:
        headers['Cookie'] = 'posta_session=' + token * 64
    if body is not None:
        headers['Content-Type'] = 'application/json'
        if not isinstance(body, bytes):
            body = json.dumps(body, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    headers.update(extra_headers or {})
    client = HTTPConnection('127.0.0.1', int(port), timeout=5)
    try:
        client.request(method, path, body, headers)
        response = client.getresponse()
        raw = response.read(6 * 1024 * 1024 + 1)
        require(len(raw) <= 6 * 1024 * 1024 and response.getheader('Cache-Control') == 'no-store')
        operation = response.getheader('X-Posta-Operation-Id')
        return response.status, json.loads(raw), operation
    finally:
        client.close()

def post(path, token, body):
    return http('POST', path, token, body)

def cli(command, token, *args, payload=None):
    request = [node, '/workspace/scripts/campaign-approval-cli.mjs', command,
               origin, 'campaign', *args]
    supplied = {'session': token * 64, **(payload or {})}
    result = subprocess.run(request, input=json.dumps(supplied, ensure_ascii=False),
                            capture_output=True, text=True, timeout=48)
    require(result.returncode == 0)
    return json.loads(result.stdout)

def utc(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00')).astimezone(timezone.utc).isoformat(
        timespec='milliseconds').replace('+00:00', 'Z')

def inspection(revision, token, approved):
    data = cli('inspect', token, revision)
    status, via_http, _ = http('GET', base + '/revisions/' + revision, token)
    require(status == 200 and data == via_http and data.get('id') == revision and
            data.get('current') is True and
            data.get('window', {}).get('purpose') == review['purpose'] and
            'audienceEmails' not in data.get('content', {}))
    if approved is None:
        require(data.get('approval') is None)
    elif type(approved) is str:
        require(type(data.get('approval')) is dict and data['approval'].get('id') == approved)
    else:
        require(data.get('approval') == approved)
    return data

# Authentication/ownership failures precede every successful write. Invalid
# approval revision is rejected before the UUID is bound to a receipt.
require(http('POST', review_path, 'a', review, {'Origin': 'https://foreign.invalid'})[0] == 403)
cookies = 'posta_session=' + 'a' * 64 + '; posta_session=' + 'b' * 64
require(http('POST', review_path, None, review, {'Cookie': cookies})[0] == 400)
duplicate = b'{"purpose":"duplicate",' + json.dumps(review).encode()[1:]
require(post(review_path, 'a', duplicate)[0] == 400)
require(post(review_path, 'a', {**review, 'tenant': 'foreign'})[0] == 400)
for token, expected in ((None, 401), ('d', 401), ('b', 403), ('c', 403)):
    status, _, _ = post(review_path, token, review)
    require(status == expected)
status, _, _ = post(approve_path, 'a', {'action': 'approve', 'revision': 'premature'})
require(status == 400)

reviewed = cli('review', 'a', '--operation', review_id, payload=review)
revision = reviewed.get('id')
require(type(reviewed) is dict and set(reviewed) ==
        {'id', 'createdAt', 'versionHash', 'audienceHash', 'window', 'checks', 'counts'} and
        type(revision) is str and revision and type(reviewed['createdAt']) is str and
        type(reviewed['versionHash']) is str and len(reviewed['versionHash']) == 64 and
        type(reviewed['audienceHash']) is str and len(reviewed['audienceHash']) == 64 and
        reviewed['window'] == {'purpose': review['purpose'],
                               'windowStart': utc(review['windowStart']),
                               'windowEnd': utc(review['windowEnd'])} and
        type(reviewed['checks']) is list and type(reviewed['counts']) is dict and
        set(reviewed['counts']) == {'requested', 'eligible', 'excluded'})
status, replay, echoed = post(review_path, 'e', review)
require(status == 201 and replay == reviewed and echoed == review_id)
before = inspection(revision, 'a', None)
require(before.get('approval') is None)

# The old approval must remain inspectable, but must never acquire the
# authorization reserved for the new review, even with the right UUID.
history_path = base + '/revisions/' + previous['revision']
for token, expected in ((None, 401), ('d', 401), ('b', 403), ('c', 403)):
    status, body, _ = http('GET', history_path, token)
    require(status == expected and 'id' not in body and 'approval' not in body)
for path in (base + '/revisions/missing', history_path.replace('/campaign/', '/other/')):
    require(http('GET', path, 'a')[0] == 404)
status, historic, _ = http('GET', history_path, 'e')
require(status == 200 and historic['id'] == previous['revision'] != revision and
        historic['current'] is False and historic['invalidatedAt'] == reviewed['createdAt'] and
        historic['invalidationReason'] == 'new_revision' and
        historic['versionHash'] == previous['versionHash'] and
        historic['audienceHash'] == previous['audienceHash'] and
        historic['approval'] == {**previous['approval'], 'invalidated_at': reviewed['createdAt'],
                                  'invalidation_reason': 'new_revision'} and
        'audienceEmails' not in historic['content'])
status, body, echoed = post(approve_path, 'e', {'action': 'approve', 'revision': previous['revision']})
require((status, body, echoed) == (409, conflict, approve_id))

approval_request = {'action': 'approve', 'revision': revision}
for token, expected in (('d', 401), ('b', 403), ('c', 403)):
    status, _, _ = post(approve_path, token, approval_request)
    require(status == expected)
# Both independent CLI clients submit the same still-unused approval UUID.
# MAIN must return the original receipt to both, with only one durable effect.
start = Barrier(2, timeout=10)
def approve_once():
    start.wait()
    return cli('approve', 'e', revision, '--operation', approve_id)

with ThreadPoolExecutor(max_workers=2) as pool:
    pending = [pool.submit(approve_once) for _ in range(2)]
    approved, duplicate_approval = [task.result() for task in pending]
require(approved == duplicate_approval)
approval_id = approved.get('id')
require(type(approved) is dict and set(approved) ==
        {'id', 'revision', 'actor', 'approvedAt', 'idempotent'} and
        type(approval_id) is str and approval_id and approved['revision'] == revision and
        approved['actor'] == 'actor' and type(approved['approvedAt']) is str and
        approved['approvedAt'] and approved['idempotent'] is False)
status, replay_approval, echoed = post(approve_path, 'a', approval_request)
require(status == 200 and replay_approval == approved and echoed == approve_id)
after = inspection(revision, 'e', approval_id)
require(cli('inspect', 'a', previous['revision']) == historic)
# The approval timestamp is generated by MAIN; compare the authenticated ID
# and status without assuming its exact clock value.
require(after['approval']['id'] == approval_id and
        type(after['approval']['approved_at']) is str and after['approval']['approved_at'] and
        after['approval']['invalidated_at'] is None)

changed = {**review, 'purpose': review['purpose'] + ' different'}
status, body, echoed = post(review_path, 'e', changed)
require((status, body, echoed) == (409, conflict, review_id))
status, body, echoed = post(approve_path, 'e', {'action': 'approve', 'revision': 'caller-selected'})
require((status, body, echoed) == (409, conflict, approve_id))
status, body, _ = post(base + '/send', 'a', {})
require(status == 503 and body == unavailable)
require(inspection(revision, 'a', after['approval']) == after)

print(json.dumps({'reviewStatus': 201, 'approvalStatus': 200, 'reviewReplay': True,
                  'concurrentApprovalClients': 2, 'sameApprovalReceipt': True,
                  'historyCliMatchesHttp': True, 'priorInvalidationReason': 'new_revision',
                  'priorApprovalRefused': 409, 'historyScopeChecked': True,
                  'originRefused': True, 'duplicateCookieRefused': True,
                  'duplicateFieldRefused': True, 'tenantOverrideRefused': True,
                  'approvalReplay': True, 'inspectionBeforeApproval': True,
                  'inspectionAfterApproval': True, 'revisionId': revision,
                  'approvalId': approval_id, 'uuidConflictStatus': 409,
                  'prematureApprovalStatus': 400, 'missingSessionStatus': 401,
                  'foreignStatus': 403, 'otherActorStatus': 403,
                  'expiredStatus': 401, 'sendStatus': 503,
                  'projectionStableAfterSend': True, 'cacheNoStore': True,
                  'send': False}))
'''


def _uuid(value):
    try:
        parsed = UUID(value)
    except (ValueError, AttributeError, TypeError):
        return False
    return parsed.version == 4 and str(parsed) == value


def verify(pid, origin, plan, before):
    """Return redacted review/approval evidence for the selected systemd pair."""
    parsed = urlparse(origin)
    if (type(pid) is not int or pid <= 1 or parsed.scheme != "http" or
            parsed.hostname != "127.0.0.1" or parsed.port is None or
            origin != f"http://127.0.0.1:{parsed.port}" or type(plan) is not dict or
            set(plan) != {"reviewId", "approveId", "review"} or
            not _uuid(plan["reviewId"]) or not _uuid(plan["approveId"]) or
            plan["reviewId"] == plan["approveId"] or type(plan["review"]) is not dict or
            set(plan["review"]) != {"action", "purpose", "windowStart", "windowEnd"} or
            plan["review"]["action"] != "review" or
            not all(type(plan["review"][key]) is str for key in ("purpose", "windowStart", "windowEnd"))):
        raise ValueError("selected revision plan unavailable")
    prior, = [row for row in before["revisions"]
              if row[1:3] == ("tenant", "campaign") and row[10] is None]
    approval, = [row for row in before["approvals"]
                 if row[1:4] == ("tenant", "campaign", prior[0]) and row[6] is None]
    previous = dict(revision=prior[0], versionHash=prior[5], audienceHash=prior[6],
                    approval=dict(id=approval[0], actor=approval[4], approved_at=approval[5]))
    node = "/fixture-deps/node" if Path("/fixture-deps/node").exists() else "/usr/bin/node"
    result = subprocess.run(
        ["/usr/bin/nsenter", "--target", str(pid), "--net", "/usr/bin/python3", "-I", "-B", "-c",
         _CHILD, str(parsed.port), node, plan["reviewId"], plan["approveId"]],
        input=json.dumps([plan["review"], previous], ensure_ascii=False, separators=(",", ":")),
        check=False, capture_output=True, text=True, timeout=120)
    if result.returncode:
        lines = re.findall(r'File "<string>", line (\d+)', result.stderr)
        raise RuntimeError("revision client failed at " + "/".join(lines))
    evidence = json.loads(result.stdout)
    required = {"reviewStatus": 201, "approvalStatus": 200, "reviewReplay": True,
                "concurrentApprovalClients": 2, "sameApprovalReceipt": True,
                "historyCliMatchesHttp": True, "priorInvalidationReason": "new_revision",
                "priorApprovalRefused": 409, "historyScopeChecked": True,
                "originRefused": True, "duplicateCookieRefused": True,
                "duplicateFieldRefused": True, "tenantOverrideRefused": True,
                "approvalReplay": True, "inspectionBeforeApproval": True,
                "inspectionAfterApproval": True, "uuidConflictStatus": 409,
                "prematureApprovalStatus": 400, "missingSessionStatus": 401,
                "foreignStatus": 403, "otherActorStatus": 403, "expiredStatus": 401,
                "sendStatus": 503, "projectionStableAfterSend": True,
                "cacheNoStore": True, "send": False}
    if (set(evidence) != set(required) | {"revisionId", "approvalId"} or
            any(evidence[key] != value for key, value in required.items()) or
            not all(type(evidence[key]) is str and re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", evidence[key])
                    for key in ("revisionId", "approvalId"))):
        raise RuntimeError("selected revision evidence mismatch")
    return evidence


def _require(value, message):
    if not value:
        raise RuntimeError(message)


def _no_sidecars(database):
    _require(not any(Path(str(database) + suffix).exists()
                     for suffix in ("-wal", "-shm", "-journal")),
             "selected MAIN gained a SQLite sidecar")


def capture(database):
    """Read an immutable comparison snapshot of the already resolved MAIN."""
    _require(isinstance(database, Path) and database.is_absolute() and
             database.resolve(strict=True) == database, "selected MAIN path unavailable")
    _no_sidecars(database)
    info = database.stat()
    _require(stat.S_ISREG(info.st_mode) and info.st_mode == stat.S_IFREG | 0o600 and
             info.st_nlink == 1, "selected MAIN inode unavailable")
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
        db.execute("PRAGMA query_only=ON")
        _require(db.execute("PRAGMA query_only").fetchone() == (1,) and
                 db.execute("PRAGMA journal_mode").fetchone() == ("delete",) and
                 db.execute("PRAGMA integrity_check").fetchall() == [("ok",)] and
                 db.execute("PRAGMA foreign_key_check").fetchone() is None,
                 "selected MAIN read-only integrity failed")
        head_rows = db.execute(
            "SELECT singleton,position,version,commitment,snapshot FROM posta_freshness_head").fetchall()
        _require(len(head_rows) == 1 and head_rows[0][0] == 1, "selected MAIN head unavailable")
        result = {
            "head": tuple(head_rows[0][1:]),
            "journal": tuple(db.execute("SELECT position,version,operation_id,operation_type,"
                                        "prior_commitment,snapshot,commitment FROM posta_freshness_log "
                                        "ORDER BY length(position),position").fetchall()),
            "receipts": tuple(db.execute("SELECT tenant,actor,campaign,operation_id,authority_id,"
                                         "contract_version,action,request_digest,finished_at,status,"
                                         "revision_id,approval_id,idempotent,reject_code "
                                         "FROM campaign_revision_receipts ORDER BY operation_id,authority_id").fetchall()),
            "revisions": tuple(db.execute("SELECT * FROM campaign_revisions ORDER BY id").fetchall()),
            "approvals": tuple(db.execute("SELECT * FROM campaign_approvals ORDER BY id").fetchall()),
            "jobs": db.execute("SELECT count(*) FROM jobs").fetchone()[0],
            "jobApprovals": db.execute("SELECT count(*) FROM campaign_job_approvals").fetchone()[0],
        }
    _no_sidecars(database)
    after_info = database.stat()
    _require((info.st_dev, info.st_ino, info.st_mode, info.st_nlink, info.st_size,
              info.st_mtime_ns, info.st_ctime_ns) ==
             (after_info.st_dev, after_info.st_ino, after_info.st_mode, after_info.st_nlink,
              after_info.st_size, after_info.st_mtime_ns, after_info.st_ctime_ns),
             "selected MAIN changed during snapshot")
    result["inode"] = (info.st_dev, info.st_ino, info.st_uid, info.st_gid)
    result["sha256"] = hashlib.sha256(database.read_bytes()).hexdigest()
    _require((after_info.st_dev, after_info.st_ino, after_info.st_size,
              after_info.st_mtime_ns, after_info.st_ctime_ns) ==
             (database.stat().st_dev, database.stat().st_ino, database.stat().st_size,
              database.stat().st_mtime_ns, database.stat().st_ctime_ns),
             "selected MAIN changed during digest")
    _no_sidecars(database)
    return result


def _added(before, after, expected, label):
    old, current = set(before), set(after)
    _require(len(old) == len(before) and len(current) == len(after) and
             old <= current and len(current - old) == expected,
             "unexpected selected MAIN " + label + " delta")
    return current - old


def audit(database, before, plan, http):
    """Bind the two successful HTTP operations to MAIN receipts and journal."""
    _require(type(before) is dict and type(plan) is dict and type(http) is dict and
             _uuid(plan.get("reviewId")) and _uuid(plan.get("approveId")) and
             http.get("reviewStatus") == 201 and http.get("approvalStatus") == 200 and
             type(http.get("revisionId")) is str and type(http.get("approvalId")) is str,
             "selected revision audit inputs unavailable")
    after = capture(database)
    _require(after["inode"] == before["inode"] and after["sha256"] != before["sha256"] and
             before["jobs"] == after["jobs"] == 0 and
             before["jobApprovals"] == after["jobApprovals"] == 0,
             "selected MAIN inode or job invariant failed")

    revision_id, approval_id = http["revisionId"], http["approvalId"]
    # A new review supersedes prior active rows. Require the exact timestamp
    # and reason for both tables, preserving every other column.
    created, = [row[4] for row in after["revisions"] if row[0] == revision_id]
    def supersede(rows, index):
        return [row[:index] + (created, 'new_revision') + row[index+2:]
                if row[1:3] == ('tenant', 'campaign') and row[index] is None else row
                for row in rows]
    revisions = _added(supersede(before["revisions"], 10), after["revisions"], 1, "revision")
    approvals = _added(supersede(before["approvals"], 6), after["approvals"], 1, "approval")
    revision = next(iter(revisions))
    approval = next(iter(approvals))
    _require(revision[0] == revision_id and revision[1:4] == ("tenant", "campaign", "actor") and
             approval[:5] == (approval_id, "tenant", "campaign", revision_id, "actor") and
             revision[10:12] == approval[6:8] == (None, None) and
             any(row[3] == "actor" and row[10] is None and row[1:3] == ("tenant", "campaign")
                 for row in before["revisions"]) and
             any(row[6] is None and row[1:3] == ("tenant", "campaign") for row in before["approvals"]),
             "selected revision or approval row does not match HTTP")

    receipts = _added(before["receipts"], after["receipts"], 2, "receipt")
    by_operation = {row[3]: row for row in receipts}
    _require(set(by_operation) == {plan["reviewId"], plan["approveId"]} and
             len(by_operation) == 2, "selected receipt UUID mismatch")
    review, approve = by_operation[plan["reviewId"]], by_operation[plan["approveId"]]
    _require(review[:3] == approve[:3] == ("tenant", "actor", "campaign") and
             (review[5], review[6], review[9], review[10], review[11], review[12], review[13]) ==
             (1, "review", 201, revision_id, None, None, None) and
             (approve[5], approve[6], approve[9], approve[10], approve[11], approve[12], approve[13]) ==
             (1, "approve", 200, revision_id, approval_id, 0, None),
             "selected receipt result mismatch")

    old_log, new_log = before["journal"], after["journal"]
    _require(len(new_log) == len(old_log) + 2 and new_log[:len(old_log)] == old_log and
             (not old_log or before["head"] ==
              (old_log[-1][0], old_log[-1][1], old_log[-1][6], old_log[-1][5])),
             "selected journal history changed")
    first, second = new_log[-2:]
    _require(first[2:4] == (review[4], "campaign-revision") and
             second[2:4] == (approve[4], "campaign-revision") and
             int(first[0]) == int(before["head"][0]) + 1 and
             int(second[0]) == int(first[0]) + 1 and
             int(first[1]) == int(before["head"][1]) + 2 and
             int(second[1]) == int(first[1]) + 2 and
             first[4] == before["head"][2] and second[4] == first[6] and
             after["head"] == (second[0], second[1], second[6], second[5]),
             "selected journal/head chain mismatch")
    return {"fixtureOnly": True, "sameMainInode": True, "integrityCheck": True,
            "foreignKeysValid": True, "twoReceipts": True, "twoJournalEntries": True,
            "oneNewRevision": True, "oneNewApproval": True, "exactOperationIds": True,
            "journalHeadChained": True, "zeroJobs": True, "sidecarsAbsent": True,
            "priorHistoryPreserved": True,
            "send": False}
