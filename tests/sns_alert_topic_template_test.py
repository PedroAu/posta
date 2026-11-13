import copy
import json
import unittest
from pathlib import Path

PATH = Path(__file__).resolve().parents[1] / "infra/aws/candidates/sns-operational-alert-topic.json"


def safe_candidate(template):
    try:
        resources = template["Resources"]
        if set(resources) != {"AlertKey", "AlertTopic", "AlertTopicPolicy"}:
            return False
        key, topic, policy = (resources[k] for k in ("AlertKey", "AlertTopic", "AlertTopicPolicy"))
        source = {"StringEquals": {"aws:SourceAccount": {"Ref": "AWS::AccountId"}},
                  "ArnLike": {"aws:SourceArn": {"Fn::Sub": "arn:${AWS::Partition}:cloudwatch:${AWS::Region}:${AWS::AccountId}:alarm:*"}}}
        key_statements = key["Properties"]["KeyPolicy"]["Statement"]
        topic_statements = policy["Properties"]["PolicyDocument"]["Statement"]
        account = {"AWS": {"Fn::Sub": "arn:${AWS::Partition}:iam::${AWS::AccountId}:root"}}
        cloudwatch = {"Service": "cloudwatch.amazonaws.com"}
        assertions = template["Rules"]["TargetAccountAndRegion"]["Assertions"]
        return (key["Type"] == "AWS::KMS::Key" and key["DeletionPolicy"] == key["UpdateReplacePolicy"] == "Retain"
                and key["Properties"]["EnableKeyRotation"] is True
                and key_statements == [
                    {"Sid": "DelegateAdministrationToAccount", "Effect": "Allow", "Principal": account, "Action": "kms:*", "Resource": "*"},
                    {"Sid": "AllowAccountCloudWatchAlarms", "Effect": "Allow", "Principal": cloudwatch, "Action": ["kms:GenerateDataKey*", "kms:Decrypt"], "Resource": "*", "Condition": source}]
                and topic["Type"] == "AWS::SNS::Topic" and topic["DeletionPolicy"] == topic["UpdateReplacePolicy"] == "Retain"
                and topic["Properties"] == {"TopicName": "posta-operational-alerts", "KmsMasterKeyId": {"Fn::GetAtt": ["AlertKey", "Arn"]}}
                and policy["Type"] == "AWS::SNS::TopicPolicy" and policy["Properties"]["Topics"] == [{"Ref": "AlertTopic"}]
                and topic_statements == [
                    {"Sid": "AccountAdministration", "Effect": "Allow", "Principal": account, "Action": ['sns:AddPermission', 'sns:DeleteTopic', 'sns:GetDataProtectionPolicy', 'sns:GetTopicAttributes', 'sns:ListSubscriptionsByTopic', 'sns:ListTagsForResource', 'sns:Publish', 'sns:PutDataProtectionPolicy', 'sns:RemovePermission', 'sns:SetTopicAttributes', 'sns:Subscribe'], "Resource": {"Ref": "AlertTopic"}},
                    {"Sid": "AllowAccountCloudWatchAlarms", "Effect": "Allow", "Principal": cloudwatch, "Action": "sns:Publish", "Resource": {"Ref": "AlertTopic"}, "Condition": source},
                    {"Sid": "DenyInsecureTransport", "Effect": "Deny", "Principal": "*", "Action": ['sns:AddPermission', 'sns:DeleteTopic', 'sns:GetDataProtectionPolicy', 'sns:GetTopicAttributes', 'sns:ListSubscriptionsByTopic', 'sns:ListTagsForResource', 'sns:Publish', 'sns:PutDataProtectionPolicy', 'sns:RemovePermission', 'sns:SetTopicAttributes', 'sns:Subscribe'], "Resource": {"Ref": "AlertTopic"}, "Condition": {"Bool": {"aws:SecureTransport": "false"}}}]
                and len(assertions) == 2
                and assertions[0]["Assert"] == {"Fn::Equals": [{"Ref": "AWS::AccountId"}, "620444453976"]}
                and assertions[1]["Assert"] == {"Fn::Equals": [{"Ref": "AWS::Region"}, "us-east-2"]}
                and template["Outputs"] == {"AlertTopicArn": {"Value": {"Ref": "AlertTopic"}}, "AlertKeyArn": {"Value": {"Fn::GetAtt": ["AlertKey", "Arn"]}}})
    except (KeyError, IndexError, TypeError):
        return False


class AlertTopicCandidateTest(unittest.TestCase):
    def test_template_and_security_mutations(self):
        template = json.loads(PATH.read_text())
        self.assertTrue(safe_candidate(template))
        for change in ("subscription", "kms_open", "topic_open", "wrong_topic", "unencrypted", "no_tls", "wrong_region", "wrong_output"):
            variant = copy.deepcopy(template)
            r = variant["Resources"]
            if change == "subscription":
                r["Subscription"] = {"Type": "AWS::SNS::Subscription", "Properties": {"Protocol": "email", "Endpoint": "not-authorized@example.invalid", "TopicArn": {"Ref": "AlertTopic"}}}
            elif change == "kms_open":
                r["AlertKey"]["Properties"]["KeyPolicy"]["Statement"][1].pop("Condition")
            elif change == "topic_open":
                r["AlertTopicPolicy"]["Properties"]["PolicyDocument"]["Statement"][1].pop("Condition")
            elif change == "wrong_topic":
                r["AlertTopic"]["Properties"]["TopicName"] = "posta-ses-events"
            elif change == "unencrypted":
                r["AlertTopic"]["Properties"].pop("KmsMasterKeyId")
            elif change == "no_tls":
                r["AlertTopicPolicy"]["Properties"]["PolicyDocument"]["Statement"].pop()
            elif change == "wrong_output":
                variant["Outputs"]["AlertTopicArn"]["Value"] = "arn:aws:sns:us-east-2:620444453976:posta-ses-events"
            else:
                variant["Rules"]["TargetAccountAndRegion"]["Assertions"].pop()
            self.assertFalse(safe_candidate(variant), change)


if __name__ == "__main__":
    unittest.main()
