"""Reproduce the proposal using verified list prices. Never call AWS or provision."""
import json
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path

root = Path(__file__).resolve().parent.parent
prices = json.loads((root / 'docs/evidence/aws-pricing-rates.json').read_text())
rate = {key: Decimal(value['usd']) for key, value in prices['rates'].items()}
D = Decimal
hours = D('730')
# Steady-state assumptions, not measurements of the owner's real workload.
backup_gib = D('0.5') * D('32') + D('0.1')
kms_requests = hours * D('3600') / D('300') * D('2')
fixed = {
    'EC2 t4g.small Linux / 730h': hours * rate['ec2_hour'],
    'EBS gp3 / 20 GiB': D('20') * rate['gp3_gib_month'],
    'IPv4 / 730h': hours * rate['ipv4_hour'],
    'KMS / 1 versao de chave': rate['kms_key_month'],
    'KMS / reuso SNS 300s, 1 publicador': kms_requests * rate['kms_request'],
    'S3 / 32 backups de 0,5 GiB + releases 0,1 GiB': backup_gib * rate['s3_gib_month'],
    # aws s3 cp uses multipart for large backups. Reserve parts + initiation +
    # completion, instead of treating each 0.5GiB backup as one PUT.
    'S3 / 2500 PUT e 100 GET': D('2500') * rate['s3_put'] + D('100') * rate['s3_get'],
    'Internet / provisao de 10 GiB': D('10') * rate['internet_gib'],
}
base = sum(fixed.values(), D('0'))
scenarios = []
for recipients in (15000, 60000, 450000):
    n = D(recipients)
    # Bill each recipient once. Two <=64KiB SNS events per recipient, one HTTPS
    # subscription; paid rates without assuming shared account free allowances.
    # 50KiB sent payload allowance even though attachments are not planned.
    ses = n / D('1000') * rate['ses_1000']
    data = n * D('50') * D('1024') / D(2**30) * rate['ses_data_gib']
    sns = n * D('2') * (rate['sns_publish'] + rate['sns_https'])
    # HTTPS resolves to Cloudflare, so do not claim free direct SNS->EC2 traffic.
    # Budget each of the two events at the entire 64KiB billing chunk.
    event_data = n * D('2') * D('64') * D('1024') / D(2**30) * rate['internet_gib']
    total = base + ses + data + sns + event_data
    scenarios.append({'recipients_per_month': recipients, 'ses_usd': str(ses),
        'email_data_allowance_usd': str(data), 'sns_usd': str(sns),
        'sns_cloudflare_data_allowance_usd': str(event_data),
        'total_usd_unrounded': str(total),
        'total_usd': str(total.quantize(D('0.01'), rounding=ROUND_HALF_UP))})
approval_path = root / 'docs/evidence/aws-approval-20261013.json'
approval = json.loads(approval_path.read_text()) if approval_path.exists() else {}
deployment_path = root / 'docs/evidence/aws-deployment-current.json'
deployment = json.loads(deployment_path.read_text()) if deployment_path.exists() else {}
result = {'checked_at': prices['checked_at'], 'currency': 'USD', 'region': 'us-east-2',
    'approved': approval.get('deployment_approved', False),
    'approved_at': approval.get('date'),
    'operational_reference_usd': approval.get('operational_reference_usd_per_month'),
    'provisioned': deployment.get('host_stack_created', False), 'ses_plan': 'ESSENTIALS',
    'fixed_and_allowances_usd': {k: str(v) for k, v in fixed.items()},
    'base_usd_unrounded': str(base), 'kms_requests_assumption': str(kms_requests),
    's3_gib_assumption': str(backup_gib), 'scenarios': scenarios,
    'free_tier_discount_applied': False,
    'excluded': ['Taxes and currency conversion', 'Existing AWS resources',
        'Additional retention, larger backups, retries and traffic beyond assumptions',
        'Future KMS rotated versions, optional add-ons or infrastructure upgrades'],
    'limitations': ['Estimate is not a hard billing ceiling.',
        'Single host, no high availability; production load remains unverified.',
        'SES production approval and a separate sending authorization are required.']}
(root / 'docs/evidence/aws-full-cost.json').write_text(json.dumps(result, indent=2)+'\n')
for row in scenarios:
    print(f"{row['recipients_per_month']} recipients/month: USD {row['total_usd']}")
print(f"Base including allowances: USD {base}; this calculation creates no infrastructure.")
