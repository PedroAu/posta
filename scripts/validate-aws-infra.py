"""Local schema and explicit guard rules; does not authenticate or deploy."""
import hashlib
import json
import subprocess
from pathlib import Path
from cfnlint.api import lint

root = Path(__file__).resolve().parent.parent
decoder = json.JSONDecoder()
def decode_stream(text):
    rows = []
    rest = text.strip()
    while rest:
        value, end = decoder.raw_decode(rest)
        rows.append(value)
        rest = rest[end:].strip()
    return rows

results = []
for name in ('posta-host', 'posta-events'):
    path = root / 'infra/aws' / (name + '.json')
    schema = lint(path.read_text(), ['us-east-2'])
    if schema:
        raise SystemExit('\n'.join(str(v) for v in schema))
    checked = subprocess.run(['cfn-guard', 'validate',
        '--rules', str(root / 'infra/aws/guard/aws'),
        '--rules', str(root / 'infra/aws/guard/posta-baseline.guard'),
        '--data', str(path), '--output-format', 'json', '--show-summary', 'none'],
        text=True, capture_output=True)
    raw = root / 'docs/evidence' / (name + '-guard-final.json')
    rows = decode_stream(checked.stdout) if checked.stdout.strip() else []
    raw.write_text(json.dumps({'results': rows, 'stderr': checked.stderr,
        'exit_code': checked.returncode}, indent=2)+'\n')
    failed = [r for r in rows if r.get('status') == 'FAIL']
    print(name, 'cfn-lint:', len(schema), 'guard failed groups:', len(failed),
        'return:', checked.returncode)
    if failed or checked.returncode:
        raise SystemExit(f'Guard failed; see {raw}')
    results.append({'template': name, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest(),
        'bytes': path.stat().st_size, 'schema_findings': len(schema),
        'failed_groups': len(failed), 'guard_evidence': str(raw.relative_to(root)),
        'pass_groups': sum(r.get('status') == 'PASS' for r in rows),
        'skip_groups': sum(r.get('status') == 'SKIP' for r in rows)})
(root / 'docs/evidence/aws-guard-validation.json').write_text(json.dumps({
    'checked_at': '2026-10-13', 'guard_version': subprocess.check_output(
        ['cfn-guard', '--version'], text=True).strip(), 'templates': results,
    'scope': 'Selected official AWS baseline plus explicit Posta constraints; not universal certification.',
    'remote_predeploy_validation': False}, indent=2)+'\n')
