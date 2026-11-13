import copy
import importlib.util
import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("alert_preflight", ROOT / "scripts/posta-alert-drill-preflight.py")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class PreflightTest(unittest.TestCase):
    def setUp(self):
        self.ident = "a" * 32
        self.name = "posta-alert-drill-" + self.ident
        self.stack = f"arn:aws:cloudformation:us-east-2:620444453976:stack/{self.name}/1234abcd-5678-1234-5678-123456789abc"
        self.topic = f"arn:aws:sns:us-east-2:620444453976:{self.name}-AlertTopic-ABC"
        self.key_id = "12345678-1234-1234-1234-123456789abc"
        self.key = f"arn:aws:kms:us-east-2:620444453976:key/{self.key_id}"
        self.queue = f"https://sqs.us-east-2.amazonaws.com/620444453976/{self.name}-DrillQueue-ABC"
        self.queue_arn = f"arn:aws:sqs:us-east-2:620444453976:{self.name}-DrillQueue-ABC"
        self.alarm = self.name + "-DrillAlarm-ABC"
        self.sub = self.topic + ":12345678-1234-1234-1234-123456789abc"
        self.template = json.loads(MODULE.TEMPLATE.read_text())
        self.physical = {"AlertKey": self.key_id, "AlertTopic": self.topic, "AlertTopicPolicy": "policy1", "DrillQueue": self.queue, "DrillQueuePolicy": "policy2", "DrillSubscription": self.sub, "DrillAlarm": self.alarm}
        self.policy = {"Version": "2012-10-17", "Statement": [
            {"Sid": "OnlySyntheticTopic", "Effect": "Allow", "Principal": {"Service": "sns.amazonaws.com"}, "Action": "sqs:SendMessage", "Resource": self.queue_arn, "Condition": {"ArnEquals": {"aws:SourceArn": self.topic}}},
            {"Sid": "DenyInsecureTransport", "Effect": "Deny", "Principal": "*", "Action": "sqs:*", "Resource": self.queue_arn, "Condition": {"Bool": {"aws:SecureTransport": "false"}}}]}
        account_root = "arn:aws:iam::620444453976:root"
        source = {"StringEquals": {"aws:SourceAccount": "620444453976"}, "ArnLike": {"aws:SourceArn": "arn:aws:cloudwatch:us-east-2:620444453976:alarm:*"}}
        self.topic_policy = {"Version": "2012-10-17", "Statement": [
            {"Sid": "AccountAdministration", "Effect": "Allow", "Principal": {"AWS": account_root}, "Action": ['sns:AddPermission', 'sns:DeleteTopic', 'sns:GetDataProtectionPolicy', 'sns:GetTopicAttributes', 'sns:ListSubscriptionsByTopic', 'sns:ListTagsForResource', 'sns:Publish', 'sns:PutDataProtectionPolicy', 'sns:RemovePermission', 'sns:SetTopicAttributes', 'sns:Subscribe'], "Resource": self.topic},
            {"Sid": "AllowAccountCloudWatchAlarms", "Effect": "Allow", "Principal": {"Service": "cloudwatch.amazonaws.com"}, "Action": "sns:Publish", "Resource": self.topic, "Condition": source},
            {"Sid": "DenyInsecureTransport", "Effect": "Deny", "Principal": "*", "Action": ['sns:AddPermission', 'sns:DeleteTopic', 'sns:GetDataProtectionPolicy', 'sns:GetTopicAttributes', 'sns:ListSubscriptionsByTopic', 'sns:ListTagsForResource', 'sns:Publish', 'sns:PutDataProtectionPolicy', 'sns:RemovePermission', 'sns:SetTopicAttributes', 'sns:Subscribe'], "Resource": self.topic, "Condition": {"Bool": {"aws:SecureTransport": "false"}}},
            {"Sid": "DenyNonSqsSubscription", "Effect": "Deny", "Principal": "*", "Action": "sns:Subscribe", "Resource": self.topic, "Condition": {"StringNotEquals": {"sns:Protocol": "sqs"}}},
            {"Sid": "DenyOtherSubscriptionEndpoint", "Effect": "Deny", "Principal": "*", "Action": "sns:Subscribe", "Resource": self.topic, "Condition": {"StringNotEquals": {"sns:Endpoint": self.queue_arn}}}]}
        self.outputs = {"AlertTopicArn": self.topic, "AlertKeyArn": self.key, "QueueUrl": self.queue, "AlarmName": self.alarm}
        self.replies = {
            ("sts", "get-caller-identity"): {"Account": "620444453976"},
            ("cloudformation", "describe-stacks"): {"Stacks": [{"StackName": self.name, "StackStatus": "CREATE_COMPLETE", "StackId": self.stack, "Parameters": [{"ParameterKey": "DrillId", "ParameterValue": self.ident}], "Outputs": [{"OutputKey": k, "OutputValue": v} for k, v in self.outputs.items()]}]},
            ("cloudformation", "get-template"): {"TemplateBody": self.template},
            ("cloudformation", "list-stack-resources"): {"StackResourceSummaries": [{"LogicalResourceId": k, "PhysicalResourceId": v, "ResourceStatus": "CREATE_COMPLETE"} for k, v in self.physical.items()]},
            ("sqs", "get-queue-attributes"): {"Attributes": {"QueueArn": self.queue_arn, "SqsManagedSseEnabled": "true", "Policy": json.dumps(self.policy)}},
            ("sns", "get-topic-attributes"): {"Attributes": {"KmsMasterKeyId": self.key, "Policy": json.dumps(self.topic_policy)}},
            ("sns", "get-subscription-attributes"): {"Attributes": {"TopicArn": self.topic, "Protocol": "sqs", "Endpoint": self.queue_arn, "PendingConfirmation": "false", "RawMessageDelivery": "false"}},
            ("sns", "list-subscriptions-by-topic"): {"Subscriptions": [{"TopicArn": self.topic, "Protocol": "sqs", "Endpoint": self.queue_arn, "SubscriptionArn": self.sub}]},
            ("kms", "describe-key"): {"KeyMetadata": {"Arn": self.key, "KeyState": "Enabled", "KeySpec": "SYMMETRIC_DEFAULT"}},
            ("cloudwatch", "describe-alarms"): {"MetricAlarms": [{"AlarmName": self.alarm, "Namespace": "Posta/SyntheticAlertDrill", "MetricName": "SyntheticMarker", "Dimensions": [{"Name": "DrillId", "Value": self.ident}], "AlarmActions": [self.topic], "ActionsEnabled": True, "Period": 60, "EvaluationPeriods": 1, "Threshold": 1, "Statistic": "Maximum", "ComparisonOperator": "GreaterThanOrEqualToThreshold", "TreatMissingData": "notBreaching"}]},
        }

    def invoke(self, *args):
        return copy.deepcopy(self.replies[args[:2]])

    def test_matches_only_isolated_stack_and_fails_closed_for_divergence(self):
        self.assertTrue(MODULE.inspect(self.invoke, self.ident, self.template)["readyForReview"])
        for field in ("account", "template", "topic", "topic_policy", "queue_policy", "subscription", "extra_subscription", "key", "alarm", "dimension"):
            saved = copy.deepcopy(self.replies)
            if field == "account": self.replies[("sts", "get-caller-identity")]["Account"] = "000000000000"
            elif field == "template": self.replies[("cloudformation", "get-template")]["TemplateBody"] = {}
            elif field == "topic": self.replies[("sns", "get-topic-attributes")]["Attributes"]["KmsMasterKeyId"] = "alias/aws/sns"
            elif field == "topic_policy": self.replies[("sns", "get-topic-attributes")]["Attributes"]["Policy"] = "{}"
            elif field == "queue_policy": self.replies[("sqs", "get-queue-attributes")]["Attributes"]["Policy"] = "{}"
            elif field == "subscription": self.replies[("sns", "get-subscription-attributes")]["Attributes"]["Protocol"] = "email"
            elif field == "extra_subscription": self.replies[("sns", "list-subscriptions-by-topic")]["Subscriptions"].append({"Protocol": "email", "Endpoint": "person@example.invalid", "TopicArn": self.topic, "SubscriptionArn": self.topic + ":extra"})
            elif field == "key": self.replies[("kms", "describe-key")]["KeyMetadata"]["KeyState"] = "Disabled"
            elif field == "alarm": self.replies[("cloudwatch", "describe-alarms")]["MetricAlarms"][0]["AlarmActions"] = []
            else: self.replies[("cloudformation", "describe-stacks")]["Stacks"][0]["Parameters"][0]["ParameterValue"] = "b" * 32
            with self.assertRaises(ValueError, msg=field): MODULE.inspect(self.invoke, self.ident, self.template)
            self.replies = saved


if __name__ == "__main__":
    unittest.main()
