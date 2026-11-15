"""Generate the reviewable CloudFormation template; never deploy resources."""
import json
from pathlib import Path

root = Path(__file__).resolve().parent.parent
ref = lambda name: {"Ref": name}
sub = lambda value: {"Fn::Sub": value}
get = lambda resource, attr: {"Fn::GetAtt": [resource, attr]}
def context(why, *must):
    return {"com.aws.cloudformation.Context": {"why": why, "must": list(must)}}
cloudflare = ["173.245.48.0/20","103.21.244.0/22","103.22.200.0/22","103.31.4.0/22","141.101.64.0/18",
    "108.162.192.0/18","190.93.240.0/20","188.114.96.0/20","197.234.240.0/22","198.41.128.0/17",
    "162.158.0.0/15","104.16.0.0/13","104.24.0.0/14","172.64.0.0/13","131.0.72.0/22"]
runtime_policy = json.loads((root/'infra/iam/posta-ses-runtime-us-east-2.json').read_text())

def actions(statement):
    value = statement.get('Action', [])
    return value if isinstance(value, list) else [value]

# The EC2 instance profile is a host-management identity, not a sender. Keep
# the historical/development runtime policy as a separate artifact, but never
# copy its send capability to the host-wide IMDS credential. A dedicated,
# process-contained sending identity remains a later architectural gate.
host_observation_policy = {
    'Version': runtime_policy['Version'],
    'Statement': [statement for statement in runtime_policy['Statement']
                  if not any(action.startswith('ses:Send') for action in actions(statement))],
}
host_observation_policy['Statement'].append({
    'Sid': 'DenyHostWideSesSend',
    'Effect': 'Deny',
    'Action': 'ses:Send*',
    'Resource': '*',
})
for statement in host_observation_policy['Statement']:
    resource = statement['Resource']
    def abstract(value):
        if value == '*': return value
        return sub(value.replace('arn:aws:', 'arn:${AWS::Partition}:').replace('us-east-2:620444453976:', '${AWS::Region}:${AWS::AccountId}:').replace('identity/rhcursos.com.br','identity/${IdentityDomain}'))
    statement['Resource'] = [abstract(v) for v in resource] if isinstance(resource,list) else abstract(resource)
    if 'Condition' in statement:
        statement['Condition']['StringEquals']['aws:RequestedRegion'] = ref('AWS::Region')
user_data = '''#!/bin/bash
set -euo pipefail
umask 077
dnf install -y docker python3 awscli-2
systemctl enable --now docker
install -d /usr/local/lib/docker/cli-plugins /opt/posta/app /opt/posta/data /opt/posta/backups
cd /tmp
curl --fail --location --proto '=https' --tlsv1.2 -o docker-compose-linux-aarch64 https://github.com/docker/compose/releases/download/v5.6.0/docker-compose-linux-aarch64
curl --fail --location --proto '=https' --tlsv1.2 -o docker-compose-linux-aarch64.sha256 https://github.com/docker/compose/releases/download/v5.6.0/docker-compose-linux-aarch64.sha256
sha256sum -c docker-compose-linux-aarch64.sha256
install -m 0755 docker-compose-linux-aarch64 /usr/local/lib/docker/cli-plugins/docker-compose
curl --fail --location --proto '=https' --tlsv1.2 -o docker-buildx https://github.com/docker/buildx/releases/download/v0.38.0/buildx-v0.38.0.linux-arm64
printf '%s  %s\\n' '38e890e1a162bfdbf32fbe91404991dc4fc28e55b0de901b34374a061bab4d2c' docker-buildx | sha256sum -c -
install -m 0755 docker-buildx /usr/local/lib/docker/cli-plugins/docker-buildx
chown 1000:1000 /opt/posta/data
chmod 0700 /opt/posta/data /opt/posta/backups
cat > /etc/systemd/system/posta.service <<'POSTA_SERVICE'
[Unit]
Description=Posta application and HTTPS proxy
Requires=docker.service
After=docker.service network-online.target
ConditionPathExists=/opt/posta/app/infra/aws/production.env
[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=/opt/posta/app
ExecStart=/usr/bin/docker compose -f infra/aws/compose.yaml up --build --detach
ExecStop=/usr/bin/docker compose -f infra/aws/compose.yaml down
TimeoutStartSec=600
[Install]
WantedBy=multi-user.target
POSTA_SERVICE
cat > /usr/local/bin/posta-backup <<'POSTA_BACKUP'
#!/bin/bash
set -euo pipefail
umask 077
POSTA_BACKUP_FILE=/opt/posta/backups/posta-$(date -u +%Y%m%dT%H%M%SZ).sqlite
python3 /opt/posta/app/scripts/backup-sqlite.py /opt/posta/data/posta.sqlite "$POSTA_BACKUP_FILE"
aws s3 cp "$POSTA_BACKUP_FILE" "s3://${StorageBucket}/backups/$(basename "$POSTA_BACKUP_FILE")" --region ${AWS::Region} --sse AES256 --only-show-errors
bash /opt/posta/app/scripts/verify-s3-backup.sh "$POSTA_BACKUP_FILE" "s3://${StorageBucket}/backups/$(basename "$POSTA_BACKUP_FILE")" "${AWS::Region}"
find /opt/posta/backups -name 'posta-*.sqlite' -type f -mmin +10080 -delete
POSTA_BACKUP
chmod 0700 /usr/local/bin/posta-backup
cat > /etc/systemd/system/posta-backup.service <<'POSTA_BACKUP_SERVICE'
[Unit]
Description=Consistent private SQLite backup
[Service]
Type=oneshot
ExecStart=/usr/local/bin/posta-backup
POSTA_BACKUP_SERVICE
cat > /etc/systemd/system/posta-backup.timer <<'POSTA_BACKUP_TIMER'
[Unit]
Description=Daily Posta backup
[Timer]
OnCalendar=*-*-* 06:00:00 UTC
Persistent=true
RandomizedDelaySec=300
[Install]
WantedBy=timers.target
POSTA_BACKUP_TIMER
systemctl daemon-reload
systemctl enable posta.service
systemctl enable --now posta-backup.timer
'''
resources = {
    'StorageBucket': {
        'Type':'AWS::S3::Bucket', 'DeletionPolicy':'Retain', 'UpdateReplacePolicy':'Retain',
        'Metadata':context('Private application releases and WAL-consistent backups.', 'Block all public access.', 'Encrypt objects; keep data after stack removal.'),
        'Properties': {'PublicAccessBlockConfiguration':dict(BlockPublicAcls=True,IgnorePublicAcls=True,BlockPublicPolicy=True,RestrictPublicBuckets=True),
            'BucketEncryption':{'ServerSideEncryptionConfiguration':[{'ServerSideEncryptionByDefault':{'SSEAlgorithm':'AES256'}}]},
            'VersioningConfiguration':{'Status':'Enabled'},
            'LifecycleConfiguration':{'Rules':[{'Id':'RetainRecentBackups','Status':'Enabled','Prefix':'backups/',
                'ExpirationInDays':30,'NoncurrentVersionExpiration':{'NoncurrentDays':1}},
                {'Id':'RemoveExpiredBackupMarkers','Status':'Enabled','Prefix':'backups/',
                 'ExpiredObjectDeleteMarker':True}]}}},
    'StorageBucketPolicy': {'Type':'AWS::S3::BucketPolicy',
        'Metadata':context('Enforce TLS for every object transfer; native boolean matches the AWS guard rule.', 'Never permit anonymous access.'),
        'Properties':{'Bucket':ref('StorageBucket'),'PolicyDocument':{'Version':'2012-10-17','Statement':[
            {'Effect':'Deny','Principal':'*','Action':'s3:*','Resource':[get('StorageBucket','Arn'),sub('${StorageBucket.Arn}/*')],
             'Condition':{'Bool':{'aws:SecureTransport':False}}}]}}},
    'InstanceRole': {'Type':'AWS::IAM::Role',
        'Metadata':context('Temporary host-management credentials for SSM, private backups and read-only provider observation; never a sender.', 'No static keys.', 'No IAM administration or role-assumption permissions.', 'Deny every SES send action on the host-wide identity.'),
        'Properties': {'AssumeRolePolicyDocument':{'Version':'2012-10-17','Statement':[{'Effect':'Allow','Principal':{'Service':'ec2.amazonaws.com'},'Action':'sts:AssumeRole'}]},
            'ManagedPolicyArns':[sub('arn:${AWS::Partition}:iam::aws:policy/AmazonSSMManagedInstanceCore')],
            'Policies':[{'PolicyName':'PostaSESObservation','PolicyDocument':host_observation_policy},
              {'PolicyName':'PostaFiles','PolicyDocument':{'Version':'2012-10-17','Statement':[
                {'Effect':'Allow','Action':'s3:GetObject','Resource':[sub('${StorageBucket.Arn}/releases/*'),sub('${StorageBucket.Arn}/backups/*')]},
                {'Effect':'Allow','Action':'s3:PutObject','Resource':sub('${StorageBucket.Arn}/backups/*')}]}}]}},
    'InstanceProfile':{'Type':'AWS::IAM::InstanceProfile','Properties':{'Roles':[ref('InstanceRole')]},
        'Metadata':context('Attach host-management credentials to EC2; application processes must not treat IMDS as sending authority.', 'Use only this stack role.', 'Never grant SES send or role assumption through this profile.')},
    'OriginSecurityGroup':{'Type':'AWS::EC2::SecurityGroup',
        'Metadata':context('Origin reachable only through Cloudflare; administration uses SSM.', 'No SSH ingress.', 'Refresh Cloudflare ranges before deployment.', 'Do not share the group.'),
        'Properties': {'GroupDescription':'Posta HTTPS origin through Cloudflare only','VpcId':ref('VpcId'),
            'SecurityGroupIngress':[{'IpProtocol':'tcp','FromPort':port,'ToPort':port,'CidrIp':cidr} for port in [80,443] for cidr in cloudflare],
            'SecurityGroupEgress':[{'IpProtocol':protocol,'FromPort':port,'ToPort':port,'CidrIp':'0.0.0.0/0'} for protocol,port in [('tcp',80),('tcp',443),('tcp',53),('udp',53)]]}},
    'Instance': {'Type':'AWS::EC2::Instance','DeletionPolicy':'Retain','UpdateReplacePolicy':'Retain',
        'Metadata':context('One persistent ARM host fits the SQLite and single-worker MVP.', 'No horizontal replicas.', 'Retain disk and take a backup before replacement.', 'HTTPS and owner bootstrap precede public traffic.', 'IMDSv2 required; hop limit 2 for containers.'),
        'Properties':{'ImageId':ref('LatestAmi'),'InstanceType':'t4g.small','IamInstanceProfile':ref('InstanceProfile'),
            'CreditSpecification':{'CPUCredits':'standard'},'DisableApiTermination':True,
            'MetadataOptions':{'HttpTokens':'required','HttpEndpoint':'enabled','HttpPutResponseHopLimit':2},
            'NetworkInterfaces':[{'DeviceIndex':'0','AssociatePublicIpAddress':True,'SubnetId':ref('PublicSubnetId'),'GroupSet':[ref('OriginSecurityGroup')]}],
            'BlockDeviceMappings':[{'DeviceName':'/dev/xvda','Ebs':{'VolumeSize':20,'VolumeType':'gp3','Encrypted':True,'DeleteOnTermination':False}}],
            'Tags':[{'Key':'Name','Value':sub('${AWS::StackName}-posta')}],
            'UserData':{'Fn::Base64':sub(user_data)}}},
    'OriginIp':{'Type':'AWS::EC2::EIP','DeletionPolicy':'Retain','UpdateReplacePolicy':'Retain',
        'Metadata':context('Stable DNS target; public IPv4 incurs hourly charges.', 'Release explicitly after decommission approval.'),'Properties':{'Domain':'vpc'}},
    'OriginIpAssociation':{'Type':'AWS::EC2::EIPAssociation','Properties':{'AllocationId':get('OriginIp','AllocationId'),'InstanceId':ref('Instance')},
        'Metadata':context('Attach the DNS target to the persistent origin.', 'Update DNS only after validating the new origin.')},
}
template = {'AWSTemplateFormatVersion':'2010-09-09',
    'Description':'Posta persistent host and private backups, with HTTPS origin restricted to Cloudflare and one SQLite worker.',
    'Metadata':{'AWSToolsMetrics':{'AWSAgentToolkit':'aws-cloudformation@2'},
        'com.aws.cloudformation.Context':{'ref':[{'at':'docs/aws-implantacao.md','has':'Staged deployment, costs, access and recovery'}],
            'must':['Do not execute before access and recurring cost approval.','Bootstrap the owner before publishing DNS.','SES production and feedback pipeline remain separate gates.','The EC2 instance profile must deny SES sending and must not assume a sending role.']}},
    'Parameters':{'VpcId':{'Type':'AWS::EC2::VPC::Id','Description':'Existing VPC, reviewed before provisioning.'},
        'PublicSubnetId':{'Type':'AWS::EC2::Subnet::Id','Description':'Existing public subnet with internet gateway route in the chosen VPC.'},
        'LatestAmi':{'Type':'AWS::SSM::Parameter::Value<AWS::EC2::Image::Id>','Default':'/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64'},
        'IdentityDomain':{'Type':'String','Default':'rhcursos.com.br','AllowedPattern':'[a-z0-9.-]+','MaxLength':253}},
    'Resources':resources,
    'Outputs':{'InstanceId':{'Value':ref('Instance')},'OriginIPv4':{'Value':ref('OriginIp')},
        'PrivateStorageBucket':{'Value':ref('StorageBucket')},'ApplicationRoleArn':{'Value':get('InstanceRole','Arn')}}}
(root/'infra/aws/posta-host.json').write_text(json.dumps(template,indent=2)+'\n')
print(f'Prepared {len(resources)} resources; no resources deployed.')
