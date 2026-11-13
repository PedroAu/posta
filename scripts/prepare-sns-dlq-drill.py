"""Generate an un-deployed, isolated synthetic SNS HTTPS DLQ experiment."""
import json
from pathlib import Path

root = Path(__file__).resolve().parent.parent
handler = (root / 'infra/aws/candidates/sns-dlq-drill-handler.py').read_text()
ref = lambda name: {'Ref': name}
att = lambda name, attr: {'Fn::GetAtt': [name, attr]}
template = {
    'AWSTemplateFormatVersion': '2010-09-09',
    'Description': 'ISOLATED SYNTHETIC DRILL ONLY: public temporary HTTPS failure target; never connect Posta.',
    'Rules': {'Target': {'Assertions': [
        {'Assert': {'Fn::Equals': [ref('AWS::AccountId'), '620444453976']}, 'AssertDescription': 'Conta incorreta.'},
        {'Assert': {'Fn::Equals': [ref('AWS::Region'), 'us-east-2']}, 'AssertDescription': 'Regiao incorreta.'},
    ]}},
    'Resources': {
        'DrillTopic': {'Type': 'AWS::SNS::Topic', 'DeletionPolicy': 'Delete', 'Properties': {'DisplayName': 'Posta isolated synthetic DLQ drill'}},
        # Synthetic data only; this queue deliberately does NOT test KMS.
        'DrillQueue': {'Type': 'AWS::SQS::Queue', 'DeletionPolicy': 'Delete', 'Properties': {'SqsManagedSseEnabled': False, 'MessageRetentionPeriod': 3600}},
        'DrillQueuePolicy': {'Type': 'AWS::SQS::QueuePolicy', 'Properties': {'Queues': [ref('DrillQueue')], 'PolicyDocument': {'Version': '2012-10-17', 'Statement': [
            {'Effect': 'Allow', 'Principal': {'Service': 'sns.amazonaws.com'}, 'Action': 'sqs:SendMessage', 'Resource': att('DrillQueue', 'Arn'), 'Condition': {'ArnEquals': {'aws:SourceArn': ref('DrillTopic')}}},
            {'Effect': 'Deny', 'Principal': '*', 'Action': 'sqs:*', 'Resource': att('DrillQueue', 'Arn'), 'Condition': {'Bool': {'aws:SecureTransport': 'false'}}},
        ]}}},
        'DrillRole': {'Type': 'AWS::IAM::Role', 'Properties': {
            'AssumeRolePolicyDocument': {'Version': '2012-10-17', 'Statement': [{'Effect': 'Allow', 'Principal': {'Service': 'lambda.amazonaws.com'}, 'Action': 'sts:AssumeRole'}]},
            'Policies': [{'PolicyName': 'confirm-only-drill-topic', 'PolicyDocument': {'Version': '2012-10-17', 'Statement': [{'Effect': 'Allow', 'Action': 'sns:ConfirmSubscription', 'Resource': ref('DrillTopic')}]}}],
        }},
        'DrillFunction': {'Type': 'AWS::Lambda::Function', 'Properties': {'Runtime': 'python3.12', 'Handler': 'index.handler', 'Role': att('DrillRole', 'Arn'), 'Code': {'ZipFile': handler}, 'Timeout': 10, 'MemorySize': 128, 'ReservedConcurrentExecutions': 1, 'Environment': {'Variables': {'DRILL_TOPIC_ARN': ref('DrillTopic')}}}},
        'DrillUrl': {'Type': 'AWS::Lambda::Url', 'Properties': {'TargetFunctionArn': att('DrillFunction', 'Arn'), 'AuthType': 'NONE', 'InvokeMode': 'BUFFERED'}},
        'AllowUrl': {'Type': 'AWS::Lambda::Permission', 'Properties': {'FunctionName': ref('DrillFunction'), 'Action': 'lambda:InvokeFunctionUrl', 'Principal': '*', 'FunctionUrlAuthType': 'NONE'}},
        'AllowUrlInvocation': {'Type': 'AWS::Lambda::Permission', 'Properties': {'FunctionName': ref('DrillFunction'), 'Action': 'lambda:InvokeFunction', 'Principal': '*', 'InvokedViaFunctionUrl': True}},
    },
    'Outputs': {'TopicArn': {'Value': ref('DrillTopic')}, 'QueueArn': {'Value': att('DrillQueue', 'Arn')}, 'QueueUrl': {'Value': ref('DrillQueue')}, 'Endpoint': {'Value': att('DrillUrl', 'FunctionUrl')}},
}
(root / 'infra/aws/candidates/sns-dlq-isolated-drill.json').write_text(json.dumps(template, indent=2) + '\n')
