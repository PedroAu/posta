#!/usr/bin/env python3
"""Build or verify the fixed post-P1 host metadata document without running it."""

import argparse
import base64
import hashlib
import json
from pathlib import Path
import zlib

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = 'infra/aws/candidates/post-p1/'
SOURCES = (
    ('scripts/posta_host_inventory.py',
     '99efe0eef08202b090b32da5367ef7a8d4859a7eec28d41377f395060f2e0b01'),
    ('infra/aws/candidates/source-p0/collector.py',
     'dc8dfbbc9c5f12eaa50cbab98b706296ff13aed7d8a2938d1f181370fd4ca173'),
    ('infra/aws/candidates/post-p1/collector.py',
     '48d28d0188d47e15036375a33f34c01b7c541f6e979723bfbbeec63b3a036102'),
)
ACCOUNT = '620444453976'
REGION = 'us-east-2'
INSTANCE = 'i-088289af2e249c75e'
PROTOCOL = 'POSTA_POST_P1_HOST_METADATA_CANDIDATE_V1'
MAX_STDOUT_BYTES = 18000
MAX_DOCUMENT_BYTES = 65536
INSPECTION_SECONDS = 180
TERMINATION_GRACE_SECONDS = 5
PLUGIN_SECONDS = 200
DELIMITER = 'POSTA_POST_P1_METADATA_FIXED'


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encoded(value):
    return (json.dumps(value, ensure_ascii=True, separators=(',', ':')) + '\n').encode('ascii')


def runner(bundle):
    packed = base64.b64encode(zlib.compress(bundle, level=9)).decode('ascii')
    return f'''import base64, hashlib, json, signal, sys, types, zlib

def stop(_signum, _frame):
    raise SystemExit(1)

signal.signal(signal.SIGTERM, stop)
try:
    decoder = zlib.decompressobj()
    raw = decoder.decompress(base64.b64decode({packed!r}, validate=True), {len(bundle) + 1})
    if (len(raw) != {len(bundle)} or not decoder.eof or decoder.unused_data or
            hashlib.sha256(raw).hexdigest() != {digest(bundle)!r}):
        raise SystemExit(1)
    items = json.loads(raw)
    if len(items) != 3:
        raise SystemExit(1)
    modules = []
    for item in items:
        source = base64.b64decode(item["source"], validate=True)
        if hashlib.sha256(source).hexdigest() != item["sha256"]:
            raise SystemExit(1)
        module = types.ModuleType("posta_post_p1_reviewed_" + str(len(modules)))
        exec(compile(source, item["path"], "exec"), module.__dict__)
        modules.append(module)
    collector = modules[2]
    try:
        rendered = collector.render_stdout(collector.collect(modules[0], modules[1]))
    except ValueError as error:
        raise SystemExit(2 if error.args == ("report_exceeds_stdout_budget",) else 1)
    output = rendered.encode("ascii")
    if len(output) > {MAX_STDOUT_BYTES}:
        raise SystemExit(2)
    if not output.endswith(b"\\n") or output.count(b"\\n") != 1:
        raise SystemExit(1)
    report = json.loads(output)
    if (report.get("protocol") != {PROTOCOL!r} or report.get("ready") is not False or
            report.get("migrationSourceEligible") is not False or report.get("sendPermitted") is not False):
        raise SystemExit(1)
    sys.stdout.buffer.write(output)
except Exception:
    raise SystemExit(1)
'''


def failure(reason):
    return encoded({'protocol': PROTOCOL, 'ready': False, 'error': reason}).decode('ascii').rstrip('\n')


def shell_command(bundle):
    return (f"""#!/bin/sh
set -eu
exec 2>/dev/null
umask 077
if /usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C /usr/bin/timeout --signal=TERM \\
    --kill-after={TERMINATION_GRACE_SECONDS}s {INSPECTION_SECONDS}s /usr/bin/python3 -I -B - <<'{DELIMITER}'
{runner(bundle)}{DELIMITER}
then
    exit 0
else
    rc=$?
    if [ "$rc" -eq 2 ]; then
        printf '%s\\n' '{failure("report_exceeds_stdout_budget")}'
    else
        printf '%s\\n' '{failure("inspection_failed_or_timeout")}'
    fi
    exit 1
fi
""")


def build(root=ROOT):
    items = []
    for path, expected in SOURCES:
        source = (root / path).read_bytes()
        if digest(source) != expected:
            raise ValueError('reviewed source drift: ' + path)
        items.append({'path': path, 'sha256': expected, 'source': base64.b64encode(source).decode('ascii')})
    bundle = encoded(items)
    document = {
        'schemaVersion': '2.2',
        'description': 'Fixed Posta post-P1 host metadata inspection. No parameters.',
        'parameters': {},
        'mainSteps': [{
            'action': 'aws:runShellScript',
            'name': 'inspectPostP1HostMetadata',
            'precondition': {'StringEquals': ['platformType', 'Linux']},
            'inputs': {'timeoutSeconds': str(PLUGIN_SECONDS), 'runCommand': [shell_command(bundle)]},
        }],
    }
    body = encoded(document)
    if len(body) > MAX_DOCUMENT_BYTES or b'{{' in body:
        raise ValueError('document envelope or interpolation violation')
    sha = digest(body)
    name = 'PostaPostP1HostMetadata-' + sha
    manifest = {
        'executionReady': False,
        'protocol': PROTOCOL,
        'candidateName': name,
        'candidateArn': f'arn:aws:ssm:{REGION}:{ACCOUNT}:document/{name}',
        'documentSha256': sha,
        'documentBytes': len(body),
        'bundleSha256': digest(bundle),
        'sources': dict(SOURCES),
        'intendedTarget': {'accountId': ACCOUNT, 'region': REGION, 'instanceId': INSTANCE},
        'limits': {
            'plugins': 1, 'inspectionSeconds': INSPECTION_SECONDS,
            'terminationGraceSeconds': TERMINATION_GRACE_SECONDS, 'pluginSeconds': PLUGIN_SECONDS,
            'stdoutBytes': MAX_STDOUT_BYTES, 'stderrBytes': 0, 'documentBytes': MAX_DOCUMENT_BYTES,
        },
    }
    return {'host-metadata-document.json': body, 'host-metadata-manifest.json': encoded(manifest)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--write', action='store_true', help='create missing candidate files locally')
    args = parser.parse_args()
    try:
        files = build()
        for name, contents in files.items():
            path = ROOT / OUTPUT / name
            if args.write and not path.exists():
                with path.open('xb') as stream:
                    stream.write(contents)
            elif path.read_bytes() != contents:
                raise ValueError('generated candidate drift: ' + name)
    except (OSError, ValueError) as error:
        parser.exit(1, str(error) + '\n')
    print(files['host-metadata-manifest.json'].decode('ascii'), end='')


if __name__ == '__main__':
    main()
