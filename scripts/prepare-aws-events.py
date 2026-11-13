"""Prepare encrypted SES feedback infrastructure for review; never deploy."""
import json
from pathlib import Path

root = Path(__file__).resolve().parent.parent
ref = lambda name: {'Ref': name}
sub = lambda value: {'Fn::Sub': value}
get = lambda resource, attr: {'Fn::GetAtt': [resource, attr]}
def context(why, *must):
    return {'com.aws.cloudformation.Context': {'why': why, 'must': list(must)}}

config_arn = sub('arn:${AWS::Partition}:ses:${AWS::Region}:${AWS::AccountId}:configuration-set/${ConfigurationSetName}')
topic_arn = sub('arn:${AWS::Partition}:sns:${AWS::Region}:${AWS::AccountId}:${TopicName}')
ses_conditions = {'StringEquals': {'aws:SourceAccount': ref('AWS::AccountId')},
                  'ArnEquals': {'aws:SourceArn': config_arn}}
resources = {
    'EventsKey': {'Type': 'AWS::KMS::Key', 'DeletionPolicy': 'Retain', 'UpdateReplacePolicy': 'Retain',
        'Metadata': context('Customer key permits SES events on encrypted SNS.',
            'Key resource * means this key only.', 'Account administration is delegated through IAM.',
            'SES source limited to this account and configuration set.', 'Retained keys continue billing.'),
        'Properties': {'Description': 'Posta SES feedback encryption', 'EnableKeyRotation': True,
            'KeyPolicy': {'Version': '2012-10-17', 'Statement': [
                {'Sid': 'EnableAccountIAMAdministration', 'Effect': 'Allow',
                 'Principal': {'AWS': sub('arn:${AWS::Partition}:iam::${AWS::AccountId}:root')},
                 'Action': 'kms:*', 'Resource': '*'},
                {'Sid': 'SESPublisherOnly', 'Effect': 'Allow', 'Principal': {'Service': 'ses.amazonaws.com'},
                 'Action': ['kms:GenerateDataKey*', 'kms:Decrypt'], 'Resource': '*',
                 'Condition': ses_conditions},
                {'Sid': 'SNSOwnTopicOnly', 'Effect': 'Allow', 'Principal': {'Service': 'sns.amazonaws.com'},
                 'Action': ['kms:GenerateDataKey*', 'kms:Decrypt'], 'Resource': '*',
                 'Condition': {'StringEquals': {'aws:SourceAccount': ref('AWS::AccountId'),
                     'kms:EncryptionContext:aws:sns:topicArn': topic_arn},
                     'ArnEquals': {'aws:SourceArn': topic_arn}}}]}}},
    'EventsKeyAlias': {'Type': 'AWS::KMS::Alias',
        'Metadata': context('Readable key reference scoped to stack.', 'Alias is not a secret.'),
        'Properties': {'AliasName': sub('alias/${AWS::StackName}-events'), 'TargetKeyId': ref('EventsKey')}},
    'EventsTopic': {'Type': 'AWS::SNS::Topic',
        'Metadata': context('Standard encrypted feedback topic; no public subscribe or publish grants.',
            'HTTPS subscription is added and confirmed after application is reachable.',
            'One subscription, no filtering and no raw delivery.', 'Validate SES/KMS integration live before sending.'),
        'Properties': {'TopicName': ref('TopicName'), 'KmsMasterKeyId': get('EventsKey', 'Arn')}},
    'EventsTopicPolicy': {'Type': 'AWS::SNS::TopicPolicy',
        'Metadata': context('Permit only chosen SES event source to publish.',
            'Use configuration-set SourceArn, not identity ARN.', 'No anonymous access.'),
        'Properties': {'Topics': [ref('EventsTopic')], 'PolicyDocument': {'Version': '2012-10-17',
            'Statement': [{'Sid': 'SESPublishFromOwnConfigurationSet', 'Effect': 'Allow',
                'Principal': {'Service': 'ses.amazonaws.com'}, 'Action': 'sns:Publish',
                'Resource': ref('EventsTopic'), 'Condition': ses_conditions}]}}},
    'MarketingConfigurationSet': {'Type': 'AWS::SES::ConfigurationSet',
        'Metadata': context('Configuration set selected by the existing app and IAM policy.',
            'Use prepared production env name.', 'Keep SEND_ENABLED false until production approval.'),
        'Properties': {'Name': ref('ConfigurationSetName')}},
    'MarketingEventDestination': {'Type': 'AWS::SES::ConfigurationSetEventDestination',
        'DependsOn': 'EventsTopicPolicy',
        'Metadata': context('Route delivery, bounce and complaint events to the signed HTTPS pipeline.',
            'No open or click tracking configured.', 'Publishing is not proof of webhook processing.'),
        'Properties': {'ConfigurationSetName': ref('MarketingConfigurationSet'),
            'EventDestination': {'Name': 'posta-feedback', 'Enabled': True,
                'MatchingEventTypes': ['delivery', 'bounce', 'complaint'],
                'SnsDestination': {'TopicARN': ref('EventsTopic')}}}},
}
template = {'AWSTemplateFormatVersion': '2010-09-09',
    'Description': 'Posta encrypted SES feedback; HTTPS subscription confirmed separately after origin deployment.',
    'Metadata': {'AWSToolsMetrics': {'AWSAgentToolkit': 'aws-cloudformation@2'},
        'com.aws.cloudformation.Context': {'ref': [{'at': 'docs/orcamento-aws.md', 'has': 'Cost and approval scope'}],
            'must': ['Do not deploy before cost and new-resource approval.',
                'Ohio region, existing RH Cursos account.', 'New key and topic are not yet operational.']}},
    'Parameters': {
        'ConfigurationSetName': {'Type': 'String', 'Default': 'posta-marketing',
            'AllowedValues': ['posta-marketing'], 'Description': 'Name matched by the existing runtime policy.'},
        'TopicName': {'Type': 'String', 'Default': 'posta-ses-events',
            'AllowedPattern': '[A-Za-z0-9_-]+', 'MaxLength': 256}},
    'Rules': {'OhioOnly': {'Assertions': [{'Assert': {'Fn::Equals': [ref('AWS::Region'), 'us-east-2']},
        'AssertDescription': 'Deploy feedback in Ohio to match the sender and runtime policy.'}]}},
    'Resources': resources,
    'Outputs': {'TopicArn': {'Description': 'SES_SNS_TOPIC_ARN; subscription remains pending.', 'Value': ref('EventsTopic')},
        'ConfigurationSet': {'Value': ref('MarketingConfigurationSet')},
        'KeyArn': {'Value': get('EventsKey', 'Arn')}}}
(root / 'infra/aws/posta-events.json').write_text(json.dumps(template, indent=2)+'\n')
print(f'Prepared {len(resources)} feedback resources; no resources deployed.')
