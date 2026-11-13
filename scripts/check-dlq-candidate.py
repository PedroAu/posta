"""Local checks of the candidate template; no AWS requests or deployment."""
import copy
import json
import subprocess
import tempfile
from pathlib import Path

from cfnlint.api import lint

root = Path(__file__).resolve().parent.parent
template_path = root / "infra/aws/candidates/sns-event-dlq.json"
guard_path = root / "infra/aws/guard/sns-event-dlq-candidate.guard"
template = json.loads(template_path.read_text())
issues = lint(json.dumps(template), ["us-east-2"])
if issues:
    raise SystemExit("\n".join(map(str, issues)))


def guard_status(value):
    with tempfile.NamedTemporaryFile(mode="w", suffix=".json") as item:
        json.dump(value, item)
        item.flush()
        result = subprocess.run(
            ["cfn-guard", "validate", "--rules", str(guard_path), "--data", item.name,
             "--output-format", "json", "--show-summary", "none"],
            text=True, capture_output=True, check=False,
        )
        try:
            report = json.loads(result.stdout)
        except json.JSONDecodeError as exc:
            raise RuntimeError("Falha ao executar cfn-guard") from exc
        if report.get("status") not in ("PASS", "FAIL"):
            raise RuntimeError("Regras nao avaliadas")
        return report["status"]


def candidate_invariants(value):
    """Check exact, intentionally narrow policy and alarm shape; not an IAM simulator."""
    try:
        resources = value["Resources"]
        key_policy = resources["EventDlqKey"]["Properties"]["KeyPolicy"]
        expected_key_policy = {
            "Version": "2012-10-17",
            "Statement": [
                {"Sid": "DelegateAdministrationToAccount", "Effect": "Allow", "Principal": {"AWS": {"Fn::Sub": "arn:${AWS::Partition}:iam::${AWS::AccountId}:root"}}, "Action": "kms:*", "Resource": "*"},
                {"Sid": "PermitSnsInAccount", "Effect": "Allow", "Principal": {"Service": "sns.amazonaws.com"}, "Action": ["kms:Decrypt", "kms:GenerateDataKey"], "Resource": "*", "Condition": {"StringEquals": {"aws:SourceAccount": {"Ref": "AWS::AccountId"}}}},
            ],
        }
        expected = {
            "Namespace": "AWS/SQS",
            "Dimensions": [{"Name": "QueueName", "Value": {"Fn::GetAtt": ["EventDlq", "QueueName"]}}],
            "Statistic": "Maximum", "Period": 60, "EvaluationPeriods": 1,
            "Threshold": 1, "ComparisonOperator": "GreaterThanOrEqualToThreshold",
            "TreatMissingData": "missing", "AlarmActions": [{"Ref": "AlarmTopicArn"}],
        }
        required_rules = [
            {"Assert": {"Fn::Equals": [{"Ref": "AWS::AccountId"}, "620444453976"]}, "AssertDescription": "Conta incorreta."},
            {"Assert": {"Fn::Equals": [{"Ref": "AWS::Region"}, "us-east-2"]}, "AssertDescription": "Regiao incorreta."},
            {"Assert": {"Fn::Not": [{"Fn::Equals": [{"Ref": "AlarmTopicArn"}, "arn:aws:sns:us-east-2:620444453976:posta-ses-events"]}]}, "AssertDescription": "O topico de alerta deve ser diferente do topico de eventos."},
        ]
        assertions = value["Rules"]["TargetAccountAndRegion"]["Assertions"]
        alarm_pattern = value["Parameters"]["AlarmTopicArn"]["AllowedPattern"]
        alarms = (("EventDlqVisibleAlarm", "ApproximateNumberOfMessagesVisible"),
                  ("EventDlqInFlightAlarm", "ApproximateNumberOfMessagesNotVisible"))
        alarms_valid = all(
            resources[name]["Type"] == "AWS::CloudWatch::Alarm"
            and all(resources[name]["Properties"].get(k) == v for k, v in expected.items())
            and resources[name]["Properties"].get("MetricName") == metric
            and resources[name]["Properties"].get("ActionsEnabled", True) is True
            for name, metric in alarms
        )
        age_expected = {
            "Metrics": [
                {"Id": "age", "MetricStat": {"Metric": {"Namespace": "AWS/SQS", "MetricName": "ApproximateAgeOfOldestMessage", "Dimensions": [{"Name": "QueueName", "Value": {"Fn::GetAtt": ["EventDlq", "QueueName"]}}]}, "Period": 60, "Stat": "Maximum"}, "ReturnData": False},
                {"Id": "ratio", "Expression": {"Fn::Sub": "age / ${RetentionSeconds}"}, "ReturnData": True},
            ],
            "EvaluationPeriods": 1, "Threshold": 0.5,
            "ComparisonOperator": "GreaterThanOrEqualToThreshold", "TreatMissingData": "missing",
            "AlarmActions": [{"Ref": "AlarmTopicArn"}],
        }
        age = resources["EventDlqAgeAlarm"]
        age_valid = (age["Type"] == "AWS::CloudWatch::Alarm" and
                     all(age["Properties"].get(k) == v for k, v in age_expected.items()) and
                     age["Properties"].get("ActionsEnabled", True) is True and
                     not any(k in age["Properties"] for k in ("MetricName", "Namespace", "Dimensions", "Period", "Statistic", "ExtendedStatistic", "Unit")))
        return (key_policy == expected_key_policy and alarms_valid and age_valid and assertions == required_rules
                and alarm_pattern == r"^arn:aws:sns:us-east-2:620444453976:[A-Za-z0-9_-]+$")
    except (KeyError, TypeError):
        return False


if guard_status(template) != "PASS":
    raise SystemExit("Modelo candidato recusado")
if not candidate_invariants(template):
    raise SystemExit("Politica KMS ou alarme candidato recusado")

for scenario in ("missing_key", "wrong_key", "missing_source", "wildcard_topic", "wildcard_queue", "extra_public_allow", "missing_tls", "missing_alarm"):
    altered = copy.deepcopy(template)
    resources = altered["Resources"]
    statements = resources["EventDlqPolicy"]["Properties"]["PolicyDocument"]["Statement"]
    if scenario == "missing_key":
        del resources["EventDlq"]["Properties"]["KmsMasterKeyId"]
    elif scenario == "wrong_key":
        resources["EventDlq"]["Properties"]["KmsMasterKeyId"] = "alias/aws/sqs"
    elif scenario == "missing_source":
        statements.pop(0)
    elif scenario == "wildcard_topic":
        statements[0]["Condition"]["ArnEquals"]["aws:SourceArn"] = "*"
    elif scenario == "wildcard_queue":
        statements[0]["Resource"] = "*"
    elif scenario == "extra_public_allow":
        statements.append({"Sid": "Open", "Effect": "Allow", "Principal": "*", "Action": "sqs:*", "Resource": "*"})
    elif scenario == "missing_tls":
        statements.pop(1)
    else:
        del resources["EventDlqVisibleAlarm"]
    if guard_status(altered) != "FAIL":
        raise SystemExit(f"Alteracao insegura nao detectada: {scenario}")

for scenario in ("kms_public", "kms_missing_condition", "alarm_disabled", "alarm_wrong_queue", "alarm_wrong_namespace", "alarm_wrong_threshold", "alarm_same_topic", "alarm_any_account", "missing_account_rule", "missing_region_rule", "missing_inflight_alarm", "inflight_wrong_metric", "inflight_disabled", "missing_age_alarm", "age_wrong_metric", "age_wrong_expression", "age_disabled", "age_invalid_mixed_fields"):
    altered = copy.deepcopy(template)
    resources = altered["Resources"]
    key_statements = resources["EventDlqKey"]["Properties"]["KeyPolicy"]["Statement"]
    alarm = resources["EventDlqVisibleAlarm"]["Properties"]
    if scenario == "kms_public":
        key_statements.append({"Effect": "Allow", "Principal": "*", "Action": "kms:*", "Resource": "*"})
    elif scenario == "kms_missing_condition":
        del key_statements[1]["Condition"]
    elif scenario == "alarm_disabled":
        alarm["ActionsEnabled"] = False
    elif scenario == "alarm_wrong_queue":
        alarm["Dimensions"][0]["Value"]["Fn::GetAtt"][0] = "OtherQueue"
    elif scenario == "alarm_wrong_namespace":
        alarm["Namespace"] = "Custom/Other"
    elif scenario == "alarm_wrong_threshold":
        alarm["Threshold"] = 100
    elif scenario == "alarm_same_topic":
        altered["Rules"]["TargetAccountAndRegion"]["Assertions"].pop()
    elif scenario == "alarm_any_account":
        altered["Parameters"]["AlarmTopicArn"]["AllowedPattern"] = r"^arn:aws:sns:.*$"
    elif scenario == "missing_inflight_alarm":
        del resources["EventDlqInFlightAlarm"]
    elif scenario == "inflight_wrong_metric":
        resources["EventDlqInFlightAlarm"]["Properties"]["MetricName"] = "ApproximateNumberOfMessagesVisible"
    elif scenario == "inflight_disabled":
        resources["EventDlqInFlightAlarm"]["Properties"]["ActionsEnabled"] = False
    elif scenario == "missing_age_alarm":
        del resources["EventDlqAgeAlarm"]
    elif scenario == "age_wrong_metric":
        resources["EventDlqAgeAlarm"]["Properties"]["Metrics"][0]["MetricStat"]["Metric"]["MetricName"] = "ApproximateNumberOfMessagesVisible"
    elif scenario == "age_wrong_expression":
        resources["EventDlqAgeAlarm"]["Properties"]["Metrics"][1]["Expression"] = "age / 1209600"
    elif scenario == "age_disabled":
        resources["EventDlqAgeAlarm"]["Properties"]["ActionsEnabled"] = False
    elif scenario == "age_invalid_mixed_fields":
        resources["EventDlqAgeAlarm"]["Properties"]["Period"] = 60
    else:
        altered["Rules"]["TargetAccountAndRegion"]["Assertions"].pop(0 if scenario == "missing_account_rule" else 1)
    if candidate_invariants(altered):
        raise SystemExit(f"Alteracao insegura nao detectada: {scenario}")

print("Modelo aceito e 26 alteracoes inseguras recusadas; validacao somente local.")
