"""Private-network HTTP check for the selected, read-only revision fixture.

Only aggregated results cross the nsenter boundary. The response body, session
tokens and campaign content remain inside the short-lived child process.
"""

import json
import re
import subprocess
from urllib.parse import urlparse


_CHILD = r'''
from http.client import HTTPConnection
import json
import re
import subprocess
import sys
from uuid import uuid4

port, revision, mode = sys.argv[1:]
base = '/api/campaigns/campaign'
path = base + '/revisions/' + revision
unavailable = {'error': 'Operação indisponível.'}

def require(value):
    if not value:
        raise RuntimeError('selected inspection fixture unavailable')

def request(method, route, session, body=None):
    headers = {'Origin': 'http://127.0.0.1:' + port, 'Connection': 'close'}
    if session is not None:
        headers['Cookie'] = 'posta_session=' + session * 64
    if body is not None:
        headers['Content-Type'] = 'application/json'
        body = json.dumps(body, separators=(',', ':'))
    client = HTTPConnection('127.0.0.1', int(port), timeout=3)
    try:
        client.request(method, route, body, headers)
        reply = client.getresponse()
        raw = reply.read(6 * 1024 * 1024 + 1)
        require(len(raw) <= 6 * 1024 * 1024 and reply.getheader('Cache-Control') == 'no-store')
        return reply.status, json.loads(raw)
    finally:
        client.close()

def exact(value, fields):
    require(type(value) is dict and set(value) == set(fields))

def clean(value):
    if type(value) is dict:
        require(not {'audienceEmails', 'contacts', 'contactIds', 'recipients',
                     'emailAddresses', 'recipientEmails', 'session', 'token'} & set(value))
        for item in value.values():
            clean(item)
    elif type(value) is list:
        for item in value:
            clean(item)

owner, first = request('GET', path, 'a')
if mode == 'revoked':
    require(owner == 503 and first == unavailable)
    print(json.dumps({'afterRevocation': owner}))
    sys.exit(0)
require(owner == 200)
exact(first, ('id', 'versionHash', 'audienceHash', 'window', 'content', 'footer',
              'checks', 'counts', 'invalidatedAt', 'invalidationReason', 'approval',
              'current', 'windowState'))
require(first['id'] == revision and first['current'] is True and
        first['windowState'] in ('before', 'active', 'expired') and
        first['invalidatedAt'] is None and first['invalidationReason'] is None)
exact(first['approval'], ('id', 'actor', 'approved_at', 'invalidated_at', 'invalidation_reason'))
require(all(type(first['approval'][key]) is str and first['approval'][key]
            for key in ('id', 'actor', 'approved_at')) and
        first['approval']['invalidated_at'] is None and
        first['approval']['invalidation_reason'] is None)
exact(first['counts'], ('requested', 'eligible', 'excluded'))
require(all(type(value) is int and value >= 0 for value in first['counts'].values()))
exact(first['window'], ('purpose', 'windowStart', 'windowEnd'))
exact(first['footer'], ('company', 'address'))
exact(first['content'], ('name', 'subject', 'preheader', 'senderName', 'senderEmail',
                         'replyTo', 'audienceMode', 'audienceName', 'segment', 'blocks'))
require(type(first['content']['blocks']) is list and type(first['checks']) is list)
for block in first['content']['blocks']:
    exact(block, ('id', 'type', 'content', 'url', 'color'))
for check in first['checks']:
    exact(check, ('label', 'ok'))
clean(first)
cli = subprocess.run(['/fixture-deps/node', '/workspace/scripts/campaign-approval-cli.mjs',
                      'inspect', 'http://127.0.0.1:' + port, 'campaign', revision],
                     input=json.dumps({'session': 'a' * 64}), text=True, capture_output=True, timeout=8)
require(cli.returncode == 0 and json.loads(cli.stdout) == first)

statuses = {}
for label, token, expected in (('foreign', 'b', 403), ('otherActor', 'c', 403),
                               ('expired', 'd', 401), ('missingSession', None, 401)):
    status, body = request('GET', path, token)
    error = {'error': 'Sessão indisponível.'} if token is None else unavailable
    require(status == expected and body == error)
    statuses[label] = status
missing = 'missing' if revision != 'missing' else 'other-missing'
status, body = request('GET', base + '/revisions/' + missing, 'a')
require(status == 404 and body == unavailable)
statuses['otherRevision'] = status

for label, route, body in (
    ('edit', base + '/revisions', {'purpose': 'fixture only'}),
    ('approve', base + '/revision-operations/' + str(uuid4()), {'action':'approve', 'revision':revision}),
    ('send', base + '/send', {}),
):
    status, response = request('POST', route, 'a', body)
    require(status == 503 and response == unavailable)
    statuses[label] = status

repeat_status, repeat = request('GET', path, 'a')
require(repeat_status == 200 and repeat == first)
print(json.dumps({'owner': owner, 'repeat': repeat_status, 'repeatIdentical': True, 'cliMatchesHttp': True,
                  'approvalLinked': True, 'contactDataAbsent': True,
                  'cacheNoStore': True, 'statuses': statuses, 'send': False}))
'''


def verify(pid, origin, revision, *, revoked=False):
    """Return sanitized evidence for one selected inspection HTTP exercise."""
    parsed = urlparse(origin)
    if (type(pid) is not int or pid <= 1 or parsed.scheme != "http" or
            parsed.hostname != "127.0.0.1" or parsed.port is None or
            origin != f"http://127.0.0.1:{parsed.port}" or
            type(revision) is not str or re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", revision) is None):
        raise ValueError("selected inspection fixture unavailable")
    process = subprocess.run(
        ["/usr/bin/nsenter", "--target", str(pid), "--net", "/usr/bin/python3",
         "-I", "-B", "-c", _CHILD, str(parsed.port), revision, "revoked" if revoked else "live"],
        check=True, capture_output=True, text=True, timeout=35)
    evidence = json.loads(process.stdout)
    expected = {"owner": 200, "repeat": 200, "repeatIdentical": True, "cliMatchesHttp": True,
                "approvalLinked": True, "contactDataAbsent": True, "cacheNoStore": True,
                "statuses": {"foreign": 403, "otherActor": 403, "expired": 401,
                             "missingSession": 401, "otherRevision": 404,
                             "edit": 503, "approve": 503, "send": 503}, "send": False}
    if evidence != ({"afterRevocation": 503} if revoked else expected):
        raise RuntimeError("selected inspection evidence mismatch")
    return evidence
