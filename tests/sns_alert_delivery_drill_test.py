import importlib.util
import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("alert_drill", ROOT / "scripts/build-alert-delivery-drill.py")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class AlertDeliveryDrillTest(unittest.TestCase):
    def test_synthetic_stack_preserves_candidate_policies_and_has_no_human_subscription(self):
        source = json.loads(MODULE.SOURCE.read_text())
        drill = MODULE.build(source)
        self.assertEqual(drill, json.loads(MODULE.DEST.read_text()))
        r, original = drill["Resources"], source["Resources"]
        self.assertEqual(r["AlertKey"]["Properties"]["KeyPolicy"], original["AlertKey"]["Properties"]["KeyPolicy"])
        statements = r["AlertTopicPolicy"]["Properties"]["PolicyDocument"]["Statement"]
        self.assertEqual(statements[:3], original["AlertTopicPolicy"]["Properties"]["PolicyDocument"]["Statement"])
        self.assertEqual(statements[3:], [
            {"Sid": "DenyNonSqsSubscription", "Effect": "Deny", "Principal": "*", "Action": "sns:Subscribe", "Resource": {"Ref": "AlertTopic"}, "Condition": {"StringNotEquals": {"sns:Protocol": "sqs"}}},
            {"Sid": "DenyOtherSubscriptionEndpoint", "Effect": "Deny", "Principal": "*", "Action": "sns:Subscribe", "Resource": {"Ref": "AlertTopic"}, "Condition": {"StringNotEquals": {"sns:Endpoint": {"Fn::GetAtt": ["DrillQueue", "Arn"]}}}},
        ])
        self.assertNotIn("TopicName", r["AlertTopic"]["Properties"])
        self.assertEqual(r["AlertKey"]["DeletionPolicy"], "Delete")
        self.assertEqual(r["AlertKey"]["Properties"]["PendingWindowInDays"], 7)
        subscriptions = [value for value in r.values() if value["Type"] == "AWS::SNS::Subscription"]
        self.assertEqual(len(subscriptions), 1)
        self.assertIn("AlertTopicPolicy", subscriptions[0]["DependsOn"])
        self.assertEqual(subscriptions[0]["Properties"], {"Protocol": "sqs", "Endpoint": {"Fn::GetAtt": ["DrillQueue", "Arn"]}, "TopicArn": {"Ref": "AlertTopic"}})
        self.assertEqual(r["DrillAlarm"]["Properties"]["AlarmActions"], [{"Ref": "AlertTopic"}])
        self.assertEqual(r["DrillAlarm"]["Properties"]["Dimensions"], [{"Name": "DrillId", "Value": {"Ref": "DrillId"}}])


if __name__ == "__main__":
    unittest.main()
