#!/usr/bin/env python3
"""Read-only preflight for an existing isolated alert drill; does not trigger or delete."""
import argparse
import json
import os
import re
import subprocess
from pathlib import Path

ACCOUNT = "620444453976"
REGION = "us-east-2"
TEMPLATE = Path(__file__).resolve().parents[1] / "infra/aws/candidates/sns-alert-delivery-drill.json"
ID = re.compile(r"^[a-f0-9]{32}$")


def inspect(aws, drill_id, expected_template):
    if not ID.fullmatch(drill_id) or aws("sts", "get-caller-identity").get("Account") != ACCOUNT:
        raise ValueError("identity unavailable")
    name = "posta-alert-drill-" + drill_id
    stacks = aws("cloudformation", "describe-stacks", "--stack-name", name).get("Stacks", [])
    if len(stacks) != 1 or stacks[0].get("StackName") != name or stacks[0].get("StackStatus") != "CREATE_COMPLETE":
        raise ValueError("stack unavailable")
    stack = stacks[0]
    stack_id = stack.get("StackId", "")
    if not re.fullmatch(rf"arn:aws:cloudformation:{REGION}:{ACCOUNT}:stack/{name}/[a-f0-9-]+", stack_id):
        raise ValueError("stack identity unavailable")
    if {p["ParameterKey"]: p["ParameterValue"] for p in stack.get("Parameters", [])} != {"DrillId": drill_id}:
        raise ValueError("parameter mismatch")
    body = aws("cloudformation", "get-template", "--stack-name", stack_id, "--template-stage", "Original").get("TemplateBody")
    if isinstance(body, str):
        body = json.loads(body)
    if body != expected_template:
        raise ValueError("template mismatch")
    outputs = {o["OutputKey"]: o["OutputValue"] for o in stack.get("Outputs", [])}
    if set(outputs) != {"AlertTopicArn", "AlertKeyArn", "QueueUrl", "AlarmName"}:
        raise ValueError("outputs unavailable")
    items = aws("cloudformation", "list-stack-resources", "--stack-name", stack_id).get("StackResourceSummaries", [])
    physical = {x["LogicalResourceId"]: x["PhysicalResourceId"] for x in items if x.get("ResourceStatus") == "CREATE_COMPLETE"}
    if len(physical) != 7 or set(physical) != set(expected_template["Resources"]):
        raise ValueError("resources unavailable")
    topic, key, url, alarm = (outputs[k] for k in ("AlertTopicArn", "AlertKeyArn", "QueueUrl", "AlarmName"))
    key_match = re.fullmatch(rf"arn:aws:kms:{REGION}:{ACCOUNT}:key/([a-f0-9]{{8}}-[a-f0-9]{{4}}-[a-f0-9]{{4}}-[a-f0-9]{{4}}-[a-f0-9]{{12}})", key)
    if not key_match or physical["AlertKey"] not in (key, key_match.group(1)) or topic != physical["AlertTopic"] or url != physical["DrillQueue"] or alarm != physical["DrillAlarm"]:
        raise ValueError("resource identity mismatch")
    if not topic.startswith(f"arn:aws:sns:{REGION}:{ACCOUNT}:{name}-") or not url.startswith(f"https://sqs.{REGION}.amazonaws.com/{ACCOUNT}/{name}-") or not alarm.startswith(name + "-"):
        raise ValueError("resource scope mismatch")
    queue_arn = f"arn:aws:sqs:{REGION}:{ACCOUNT}:{url.rsplit('/', 1)[-1]}"
    attrs = aws("sqs", "get-queue-attributes", "--queue-url", url, "--attribute-names", "QueueArn", "SqsManagedSseEnabled", "Policy").get("Attributes", {})
    queue_policy = json.loads(attrs.get("Policy", "null"))
    expected_queue_policy = {"Version": "2012-10-17", "Statement": [
        {"Sid": "OnlySyntheticTopic", "Effect": "Allow", "Principal": {"Service": "sns.amazonaws.com"}, "Action": "sqs:SendMessage", "Resource": queue_arn, "Condition": {"ArnEquals": {"aws:SourceArn": topic}}},
        {"Sid": "DenyInsecureTransport", "Effect": "Deny", "Principal": "*", "Action": "sqs:*", "Resource": queue_arn, "Condition": {"Bool": {"aws:SecureTransport": "false"}}}]}
    topic_attrs = aws("sns", "get-topic-attributes", "--topic-arn", topic).get("Attributes", {})
    topic_policy = json.loads(topic_attrs.get("Policy", "null"))
    account_root = f"arn:aws:iam::{ACCOUNT}:root"
    cloudwatch_arn = f"arn:aws:cloudwatch:{REGION}:{ACCOUNT}:alarm:*"
    topic_conditions = {"StringEquals": {"aws:SourceAccount": ACCOUNT}, "ArnLike": {"aws:SourceArn": cloudwatch_arn}}
    expected_topic_statements = [
        {"Sid": "AccountAdministration", "Effect": "Allow", "Principal": {"AWS": account_root}, "Action": ['sns:AddPermission', 'sns:DeleteTopic', 'sns:GetDataProtectionPolicy', 'sns:GetTopicAttributes', 'sns:ListSubscriptionsByTopic', 'sns:ListTagsForResource', 'sns:Publish', 'sns:PutDataProtectionPolicy', 'sns:RemovePermission', 'sns:SetTopicAttributes', 'sns:Subscribe'], "Resource": topic},
        {"Sid": "AllowAccountCloudWatchAlarms", "Effect": "Allow", "Principal": {"Service": "cloudwatch.amazonaws.com"}, "Action": "sns:Publish", "Resource": topic, "Condition": topic_conditions},
        {"Sid": "DenyInsecureTransport", "Effect": "Deny", "Principal": "*", "Action": ['sns:AddPermission', 'sns:DeleteTopic', 'sns:GetDataProtectionPolicy', 'sns:GetTopicAttributes', 'sns:ListSubscriptionsByTopic', 'sns:ListTagsForResource', 'sns:Publish', 'sns:PutDataProtectionPolicy', 'sns:RemovePermission', 'sns:SetTopicAttributes', 'sns:Subscribe'], "Resource": topic, "Condition": {"Bool": {"aws:SecureTransport": "false"}}},
        {"Sid": "DenyNonSqsSubscription", "Effect": "Deny", "Principal": "*", "Action": "sns:Subscribe", "Resource": topic, "Condition": {"StringNotEquals": {"sns:Protocol": "sqs"}}},
        {"Sid": "DenyOtherSubscriptionEndpoint", "Effect": "Deny", "Principal": "*", "Action": "sns:Subscribe", "Resource": topic, "Condition": {"StringNotEquals": {"sns:Endpoint": queue_arn}}},
    ]
    subscription = aws("sns", "get-subscription-attributes", "--subscription-arn", physical["DrillSubscription"]).get("Attributes", {})
    subscriptions = aws("sns", "list-subscriptions-by-topic", "--topic-arn", topic).get("Subscriptions")
    key_meta = aws("kms", "describe-key", "--key-id", key).get("KeyMetadata", {})
    alarms = aws("cloudwatch", "describe-alarms", "--alarm-names", alarm).get("MetricAlarms", [])
    if (attrs.get("QueueArn") != queue_arn or attrs.get("SqsManagedSseEnabled") != "true" or queue_policy != expected_queue_policy or topic_attrs.get("KmsMasterKeyId") != key or
            not isinstance(topic_policy, dict) or topic_policy.get("Version") != "2012-10-17" or topic_policy.get("Statement") != expected_topic_statements or
            subscription.get("TopicArn") != topic or subscription.get("Protocol") != "sqs" or subscription.get("Endpoint") != queue_arn or
            subscription.get("PendingConfirmation") != "false" or subscription.get("RawMessageDelivery") != "false" or
            not isinstance(subscriptions, list) or len(subscriptions) != 1 or not isinstance(subscriptions[0], dict) or
            subscriptions[0].get("SubscriptionArn") != physical["DrillSubscription"] or subscriptions[0].get("TopicArn") != topic or
            subscriptions[0].get("Protocol") != "sqs" or subscriptions[0].get("Endpoint") != queue_arn or
            key_meta.get("Arn") != key or key_meta.get("KeyState") != "Enabled" or key_meta.get("KeySpec") != "SYMMETRIC_DEFAULT" or
            len(alarms) != 1):
        raise ValueError("resources mismatch")
    a = alarms[0]
    if (a.get("AlarmName") != alarm or a.get("Namespace") != "Posta/SyntheticAlertDrill" or a.get("MetricName") != "SyntheticMarker" or
            a.get("Dimensions") != [{"Name": "DrillId", "Value": drill_id}] or a.get("AlarmActions") != [topic] or a.get("ActionsEnabled") is not True or
            a.get("Period") != 60 or a.get("EvaluationPeriods") != 1 or a.get("Threshold") != 1 or a.get("Statistic") != "Maximum" or
            a.get("ComparisonOperator") != "GreaterThanOrEqualToThreshold" or a.get("TreatMissingData") != "notBreaching"):
        raise ValueError("alarm mismatch")
    return {"stackId": stack_id, "topicArn": topic, "keyArn": key, "queueUrl": url, "alarmName": alarm, "readyForReview": True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--drill-id", required=True)
    args = parser.parse_args()
    env = {k: v for k, v in os.environ.items() if not k.startswith("AWS_ENDPOINT_URL") and k != "AWS_CA_BUNDLE"}
    env.update({"AWS_IGNORE_CONFIGURED_ENDPOINT_URLS": "true", "AWS_MAX_ATTEMPTS": "1", "AWS_PAGER": ""})

    def aws(*command):
        result = subprocess.run(["aws", *command, "--region", REGION, "--output", "json", "--no-cli-pager"], env=env, capture_output=True, text=True, timeout=35, check=False)
        if result.returncode:
            raise ValueError("AWS observation unavailable")
        return json.loads(result.stdout or "{}")

    try:
        print(json.dumps(inspect(aws, args.drill_id, json.loads(TEMPLATE.read_text()))))
    except (ValueError, OSError, KeyError, json.JSONDecodeError, subprocess.TimeoutExpired):
        print(json.dumps({"readyForReview": False, "reason": "preflight_unavailable"}))
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
