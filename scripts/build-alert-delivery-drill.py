#!/usr/bin/env python3
"""Build an isolated, unsubscribed-to-humans alarm delivery drill; no AWS calls."""
import copy
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "infra/aws/candidates/sns-operational-alert-topic.json"
DEST = ROOT / "infra/aws/candidates/sns-alert-delivery-drill.json"


def build(source):
    source_resources = source["Resources"]
    if set(source_resources) != {"AlertKey", "AlertTopic", "AlertTopicPolicy"}:
        raise ValueError("unexpected alert candidate")
    result = copy.deepcopy(source)
    result["Description"] = "ISOLATED SYNTHETIC DRILL: no human subscription, no email, delete stack after use."
    result["Parameters"] = {"DrillId": {"Type": "String", "AllowedPattern": "^[a-f0-9]{32}$", "Description": "Unique synthetic identifier."}}
    resources = result["Resources"]
    for name in ("AlertKey", "AlertTopic"):
        resources[name]["DeletionPolicy"] = "Delete"
        resources[name]["UpdateReplacePolicy"] = "Delete"
    resources["AlertKey"]["Properties"]["PendingWindowInDays"] = 7
    # Let CloudFormation name the topic: never target the operational topic.
    resources["AlertTopic"]["Properties"].pop("TopicName")
    resources["DrillQueue"] = {"Type": "AWS::SQS::Queue", "Properties": {"SqsManagedSseEnabled": True, "MessageRetentionPeriod": 3600}}
    # Restrict the test topic itself, in addition to inspecting subscriptions.
    # Separate denies implement OR: either a different protocol or endpoint
    # is rejected. Administrators who can change the policy remain trusted.
    statements = resources["AlertTopicPolicy"]["Properties"]["PolicyDocument"]["Statement"]
    for sid, key, allowed in (
        ("DenyNonSqsSubscription", "sns:Protocol", "sqs"),
        ("DenyOtherSubscriptionEndpoint", "sns:Endpoint", {"Fn::GetAtt": ["DrillQueue", "Arn"]}),
    ):
        statements.append({"Sid": sid, "Effect": "Deny", "Principal": "*", "Action": "sns:Subscribe", "Resource": {"Ref": "AlertTopic"}, "Condition": {"StringNotEquals": {key: allowed}}})
    resources["DrillQueuePolicy"] = {
        "Type": "AWS::SQS::QueuePolicy", "Properties": {
            "Queues": [{"Ref": "DrillQueue"}], "PolicyDocument": {"Version": "2012-10-17", "Statement": [
                {"Sid": "OnlySyntheticTopic", "Effect": "Allow", "Principal": {"Service": "sns.amazonaws.com"}, "Action": "sqs:SendMessage", "Resource": {"Fn::GetAtt": ["DrillQueue", "Arn"]}, "Condition": {"ArnEquals": {"aws:SourceArn": {"Ref": "AlertTopic"}}}},
                {"Sid": "DenyInsecureTransport", "Effect": "Deny", "Principal": "*", "Action": "sqs:*", "Resource": {"Fn::GetAtt": ["DrillQueue", "Arn"]}, "Condition": {"Bool": {"aws:SecureTransport": "false"}}}]}},
    }
    resources["DrillSubscription"] = {"Type": "AWS::SNS::Subscription", "DependsOn": ["DrillQueuePolicy", "AlertTopicPolicy"], "Properties": {"Protocol": "sqs", "Endpoint": {"Fn::GetAtt": ["DrillQueue", "Arn"]}, "TopicArn": {"Ref": "AlertTopic"}}}
    resources["DrillAlarm"] = {"Type": "AWS::CloudWatch::Alarm", "DependsOn": ["DrillSubscription", "AlertTopicPolicy"], "Properties": {
        "Namespace": "Posta/SyntheticAlertDrill", "MetricName": "SyntheticMarker", "Dimensions": [{"Name": "DrillId", "Value": {"Ref": "DrillId"}}],
        "Statistic": "Maximum", "Period": 60, "EvaluationPeriods": 1, "Threshold": 1, "ComparisonOperator": "GreaterThanOrEqualToThreshold",
        "TreatMissingData": "notBreaching", "AlarmActions": [{"Ref": "AlertTopic"}]}}
    result["Outputs"].update({"QueueUrl": {"Value": {"Ref": "DrillQueue"}}, "AlarmName": {"Value": {"Ref": "DrillAlarm"}}})
    return result


if __name__ == "__main__":
    template = build(json.loads(SOURCE.read_text()))
    # Explicit exclusive creation avoids silently replacing an existing file.
    with DEST.open("x", encoding="utf-8") as handle:
        json.dump(template, handle, indent=2, ensure_ascii=True)
        handle.write("\n")
    print(DEST)
