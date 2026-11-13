"""Read-only account/network inventory. No provisioning or permissions changes."""
import argparse
import json
import subprocess
from datetime import datetime, timezone
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--profile', default='default')
args = parser.parse_args()
root = Path(__file__).resolve().parent.parent
def aws(service, operation, *parameters):
    call = subprocess.run(['aws', service, operation, '--profile', args.profile,
        '--region', 'us-east-2', '--output', 'json', '--no-cli-pager', *parameters],
        text=True, capture_output=True)
    if call.returncode:
        raise RuntimeError(call.stderr.strip())
    return json.loads(call.stdout)

identity = aws('sts', 'get-caller-identity')
if identity['Account'] != '620444453976':
    raise SystemExit('Account mismatch: refuse to continue.')
vpcs = aws('ec2', 'describe-vpcs')
subnets = aws('ec2', 'describe-subnets')
routes = aws('ec2', 'describe-route-tables')
gateways = aws('ec2', 'describe-internet-gateways')
quota = aws('service-quotas', 'get-service-quota', '--service-code', 'ec2',
    '--quota-code', 'L-1216C47A')
image = aws('ssm', 'get-parameter', '--name',
    '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64')
ami = aws('ec2', 'describe-images', '--image-ids', image['Parameter']['Value'])
assert ami['Images'][0]['Architecture'] == 'arm64'
offers = aws('ec2', 'describe-instance-type-offerings', '--location-type',
    'availability-zone', '--filters', 'Name=instance-type,Values=t4g.small')
available_zones = {r['Location'] for r in offers['InstanceTypeOfferings']}
default_vpcs = {v['VpcId'] for v in vpcs['Vpcs'] if v.get('IsDefault') and v['State'] == 'available'}
attached_gates = {g['InternetGatewayId']: {a['VpcId'] for a in g['Attachments']
    if a['State'] == 'available'} for g in gateways['InternetGateways']}
choices = []
for subnet in subnets['Subnets']:
    if subnet['VpcId'] not in default_vpcs or subnet['State'] != 'available':
        continue
    if subnet['AvailabilityZone'] not in available_zones:
        continue
    explicit = [t for t in routes['RouteTables'] if any(
        a.get('SubnetId') == subnet['SubnetId'] for a in t.get('Associations', []))]
    inherited = [t for t in routes['RouteTables'] if t['VpcId'] == subnet['VpcId']
        and any(a.get('Main') for a in t.get('Associations', []))]
    matching = explicit or inherited
    if any(r.get('DestinationCidrBlock') == '0.0.0.0/0' and r.get('State') == 'active'
        and subnet['VpcId'] in attached_gates.get(r.get('GatewayId'), set())
        for t in matching for r in t['Routes']):
        choices.append({'VpcId': subnet['VpcId'], 'PublicSubnetId': subnet['SubnetId'],
            'AvailabilityZone': subnet['AvailabilityZone'],
            'AvailableIpAddressCount': subnet['AvailableIpAddressCount']})
choices.sort(key=lambda r: (-r['AvailableIpAddressCount'], r['AvailabilityZone']))
result = {'checked_at_utc': datetime.now(timezone.utc).isoformat(), 'identity': identity,
    'region': 'us-east-2', 'public_default_subnets': choices,
    'on_demand_standard_vcpu_quota': quota['Quota']['Value'],
    'resolved_arm_ami': image['Parameter']['Value'], 'read_only': True,
    'limitations': ['No quota usage calculation; check existing instance consumption.',
        'Network ACL and existing DNS/resource conflicts require review before change sets.']}
(root / 'docs/evidence/aws-network-preflight.json').write_text(json.dumps(result, indent=2)+'\n')
print('Verified expected account; eligible default public subnets:', len(choices))
if not choices:
    raise SystemExit('No default public subnet verified. Review existing networks; no VPC created.')
print(json.dumps(choices[0], indent=2))
