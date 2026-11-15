import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectPostaAwsInventory } from "../scripts/posta-aws-inventory.mjs";

const account = "620444453976";
const instance = "i-088289af2e249c75e";
const topic = `arn:aws:sns:us-east-2:${account}:posta-ses-events`;
const alertTopic = `arn:aws:sns:us-east-2:${account}:posta-operational-alerts`;
const authorityTable = "posta-freshness-authority-AuthorityTable-8QA4U396H3FB";
const eventQueue = `https://sqs.us-east-2.amazonaws.com/${account}/posta-event-direct-queue-EventQueue-OxHrc9DnY1M4`;
const failureQueue = `https://sqs.us-east-2.amazonaws.com/${account}/posta-event-direct-queue-SubscriptionFailureQueue-GivjnUG815kO`;
const eventAgeAlarm = "posta-event-direct-queue-EventAgeAlarm-5lmLChr8MPhT";
const failureAlarm = "posta-event-direct-queue-SubscriptionFailureAlarm-PTYqutidAYgs";
const data = {
  identity: { Account: account, Arn: "secret-must-not-appear" },
  hostStack: { Stacks: [{ StackStatus: "UPDATE_COMPLETE", Outputs: [{ OutputKey: "InstanceId", OutputValue: instance }] }] },
  eventsStack: { Stacks: [{ StackStatus: "CREATE_COMPLETE", Outputs: [{ OutputKey: "TopicArn", OutputValue: topic }] }] },
  host: { Reservations: [{ Instances: [{ InstanceId: instance, State: { Name: "running" }, InstanceType: "t4g.small", Architecture: "arm64", UserData: "sensitive" }] }] },
  ssm: { InstanceInformationList: [{ InstanceId: instance, PingStatus: "Online" }] },
  sesAccount: { ProductionAccessEnabled: true, SendingEnabled: true, SendQuota: { Max24HourSend: 100, MaxSendRate: 2 } },
  sesIdentity: { VerifiedForSendingStatus: true, DkimAttributes: { Status: "SUCCESS", Tokens: ["sensitive"] } },
  sesDestinations: { EventDestinations: [{ Enabled: true, SnsDestination: { TopicArn: topic }, MatchingEventTypes: ["BOUNCE", "DELIVERY"] }] },
  snsSubscription: { Attributes: { TopicArn: topic, Protocol: "https", Endpoint: "https://posta.rhcursos.com.br/webhooks/ses", PendingConfirmation: "false", RawMessageDelivery: "false", FilterPolicy: "{}" } },
  authorityStack: { Stacks: [{ StackStatus: "CREATE_COMPLETE" }] },
  authorityResources: { StackResourceSummaries: [{ LogicalResourceId: "AuthorityTable", PhysicalResourceId: authorityTable, ResourceType: "AWS::DynamoDB::Table", ResourceStatus: "CREATE_COMPLETE" }] },
  authorityTable: { Table: { TableName: authorityTable, TableId: "a428dcf3-da71-4f5c-ae16-5be335a49c9a", TableArn: `arn:aws:dynamodb:us-east-2:${account}:table/${authorityTable}`, TableStatus: "ACTIVE", KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }, { AttributeName: "sk", KeyType: "RANGE" }], BillingModeSummary: { BillingMode: "PAY_PER_REQUEST" }, DeletionProtectionEnabled: true, SSEDescription: { Status: "ENABLED", KMSMasterKeyArn: "sensitive" }, ItemCount: 0 } },
  authorityBackups: { ContinuousBackupsDescription: { ContinuousBackupsStatus: "ENABLED", PointInTimeRecoveryDescription: { PointInTimeRecoveryStatus: "ENABLED", RecoveryPeriodInDays: 35, LatestRestorableDateTime: "sensitive" } } },
  eventQueueStack: { Stacks: [{ StackStatus: "UPDATE_COMPLETE" }] },
  eventQueueResources: { StackResourceSummaries: [
    { LogicalResourceId: "EventQueue", PhysicalResourceId: eventQueue, ResourceType: "AWS::SQS::Queue", ResourceStatus: "CREATE_COMPLETE" },
    { LogicalResourceId: "SubscriptionFailureQueue", PhysicalResourceId: failureQueue, ResourceType: "AWS::SQS::Queue", ResourceStatus: "CREATE_COMPLETE" },
    { LogicalResourceId: "EventSubscription", PhysicalResourceId: `${topic}:fixture`, ResourceType: "AWS::SNS::Subscription", ResourceStatus: "CREATE_COMPLETE" },
    { LogicalResourceId: "EventAgeAlarm", PhysicalResourceId: eventAgeAlarm, ResourceType: "AWS::CloudWatch::Alarm", ResourceStatus: "UPDATE_COMPLETE" },
    { LogicalResourceId: "SubscriptionFailureAlarm", PhysicalResourceId: failureAlarm, ResourceType: "AWS::CloudWatch::Alarm", ResourceStatus: "UPDATE_COMPLETE" },
  ] },
  eventQueue: { Attributes: { ApproximateNumberOfMessages: "0", ApproximateNumberOfMessagesNotVisible: "0", ApproximateNumberOfMessagesDelayed: "0", MessageRetentionPeriod: "1209600", VisibilityTimeout: "30", KmsMasterKeyId: `arn:aws:kms:us-east-2:${account}:key/fixture` } },
  subscriptionFailureQueue: { Attributes: { ApproximateNumberOfMessages: "0", ApproximateNumberOfMessagesNotVisible: "0", ApproximateNumberOfMessagesDelayed: "0", MessageRetentionPeriod: "1209600", VisibilityTimeout: "30", KmsMasterKeyId: `arn:aws:kms:us-east-2:${account}:key/fixture` } },
  eventAlarms: { MetricAlarms: [
    { AlarmName: eventAgeAlarm, ActionsEnabled: true, AlarmActions: [alertTopic], InsufficientDataActions: [alertTopic], Namespace: "AWS/SQS", MetricName: "ApproximateAgeOfOldestMessage", StateValue: "OK", StateReason: "sensitive" },
    { AlarmName: failureAlarm, ActionsEnabled: true, AlarmActions: [alertTopic], InsufficientDataActions: [alertTopic], Namespace: "AWS/SQS", MetricName: "ApproximateNumberOfMessagesVisible", StateValue: "OK", StateReason: "sensitive" },
  ], CompositeAlarms: [] },
  functions: { Functions: [] },
};
const clock = () => new Date("2026-11-05T12:00:00.000Z");

test("inventory checks the expected account first, summarizes only safe metadata, and never claims readiness", async () => {
  const calls = [];
  const report = await collectPostaAwsInventory({ query: async (name) => { calls.push(name); return data[name]; }, now: clock });
  assert.equal(calls[0], "identity");
  assert.equal(calls.length, 19);
  assert.equal(report.account_verified, true);
  assert.equal(report.checks.host_stack.value.historical_instance_matches, true);
  assert.equal(report.checks.sns_subscription.value.endpoint_matches, true);
  assert.equal(report.checks.ses_destination.value.matching_enabled_sns, true);
  assert.equal(report.runtime.value, null);
  assert.equal(report.checks.authority_table.value.identity_matches, true);
  assert.equal(report.checks.authority_recovery.value.point_in_time_recovery_enabled, true);
  assert.equal(report.checks.event_queue.value.retention_seconds, 1209600);
  assert.equal(report.checks.event_queue.value.processing_redrive_configured, false);
  assert.equal(report.checks.event_alarms.value.all_insufficient_data_actions_match, true);
  assert.equal(report.checks.posta_lambdas.value.visible_posta_prefixed_count, 0);
  assert.equal(report.authority.reason, "storage_observed_mediator_absent");
  assert.equal(report.production_ready, false);
  assert.doesNotMatch(JSON.stringify(report), /secret-must-not-appear|sensitive/);
});

test("wrong account or expired credentials stop all later requests and expose no raw errors", async () => {
  for (const [query, reason] of [
    [async () => ({ Account: "000000000000" }), "account_mismatch"],
    [async () => { throw new Error("ExpiredToken secret-must-not-appear"); }, "credentials_expired"],
  ]) {
    let calls = 0;
    const report = await collectPostaAwsInventory({ query: async (...args) => { calls++; return query(...args); }, now: clock });
    assert.equal(calls, 1);
    assert.equal(report.identity.reason, reason);
    assert.equal(report.account_verified, false);
    assert.equal(report.checks.instance.value, null);
    assert.doesNotMatch(JSON.stringify(report), /secret-must-not-appear/);
  }
});

test("partial access and unexpected shapes remain null, never inferred false or zero", async () => {
  const report = await collectPostaAwsInventory({ query: async (name) => {
    if (name === "ssm") throw new Error("AccessDenied sensitive");
    if (name === "sesAccount") return {};
    if (name === "hostStack") return { Stacks: [] };
    return data[name];
  }, now: clock });
  assert.deepEqual(report.checks.ssm, { value: null, reason: "access_denied" });
  assert.deepEqual(report.checks.ses_account, { value: null, reason: "unexpected_response" });
  assert.deepEqual(report.checks.host_stack, { value: null, reason: "unexpected_response" });
  assert.equal(report.production_ready, false);
  assert.doesNotMatch(JSON.stringify(report), /sensitive/);
});

test("inventory rejects malformed clock and configuration", async () => {
  await assert.rejects(collectPostaAwsInventory({ query: async () => ({}), now: () => new Date("invalid") }));
  await assert.rejects(collectPostaAwsInventory({ query: null }));
});

test("incomplete nested fields are identified and malformed destinations cannot imply absence", async () => {
  const report = await collectPostaAwsInventory({ query: async (name) => {
    if (name === "host") return { Reservations: [{ Instances: [{ InstanceId: instance }] }] };
    if (name === "sesDestinations") return { EventDestinations: [{}] };
    if (name === "snsSubscription") return { Attributes: {} };
    return data[name];
  }, now: clock });
  assert.equal(report.checks.instance.reason, "incomplete_response");
  assert.deepEqual(report.checks.instance.incomplete_fields, ["state", "type", "architecture"]);
  assert.equal(report.checks.ses_destination.value.matching_enabled_sns, null);
  assert.equal(report.checks.ses_destination.value.event_types, null);
  assert.equal(report.checks.ses_destination.reason, "incomplete_response");
  assert.equal(report.checks.sns_subscription.reason, "incomplete_response");
  assert.equal(report.checks.sns_subscription.value.filter_policy_present, null);
});

test("SNS filter policy distinguishes empty object, present keys and unknown data", async () => {
  for (const [policy, expected, reason] of [
    ["{}", false, null],
    ["  { \n } ", false, null],
    ['{"event":["bounce"]}', true, null],
    ["invalid secret-must-not-appear", null, "incomplete_response"],
    ["", null, "incomplete_response"],
    ["null", null, "incomplete_response"],
    ["[]", null, "incomplete_response"],
    ["true", null, "incomplete_response"],
    [undefined, null, "incomplete_response"],
  ]) {
    const report = await collectPostaAwsInventory({ query: async (name) => name === "snsSubscription"
      ? { Attributes: { ...data.snsSubscription.Attributes, FilterPolicy: policy } }
      : data[name], now: clock });
    assert.equal(report.checks.sns_subscription.value.filter_policy_present, expected);
    assert.equal(report.checks.sns_subscription.reason, reason);
    if (reason) assert.deepEqual(report.checks.sns_subscription.incomplete_fields, ["filter_policy_present"]);
    assert.doesNotMatch(JSON.stringify(report), /secret-must-not-appear/);
    assert.equal(report.production_ready, false);
  }
});

test("the real CLI reports partial output and exits nonzero with a fake AWS executable", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-aws-inventory-test-"));
  try {
    const fake = join(dir, "aws");
    const log = join(dir, "calls.log");
    writeFileSync(fake, `#!${process.execPath}\nconst fs=require('node:fs');fs.appendFileSync(process.env.AWS_TEST_LOG,JSON.stringify(process.argv.slice(2))+'\\n');const [service,op]=process.argv.slice(2);let response={};if(service==='sts')response={Account:'${account}',Arn:'secret-must-not-appear'};else if(service==='cloudformation')response={Stacks:[{StackStatus:'OK'}]};else if(service==='ec2')response={Reservations:[{Instances:[{InstanceId:'${instance}'}]}]};else if(service==='ssm')response={InstanceInformationList:[]};else if(service==='sns')response={Attributes:{}};else if(op==='get-account')response={ProductionAccessEnabled:true,SendingEnabled:true};else if(op==='get-email-identity')response={VerifiedForSendingStatus:true};else if(op==='get-configuration-set-event-destinations')response={EventDestinations:[{}]};process.stdout.write(JSON.stringify(response));\n`);
    chmodSync(fake, 0o700);
    const run = spawnSync(process.execPath, ["scripts/posta-aws-inventory.mjs", "--profile", "synthetic"], { cwd: process.cwd(), encoding: "utf8", env: { ...process.env, PATH: dir, AWS_TEST_LOG: log }, timeout: 10000 });
    assert.equal(run.status, 1, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.account_verified, true);
    assert.equal(report.checks.instance.reason, "incomplete_response");
    assert.equal(report.checks.ses_destination.value.matching_enabled_sns, null);
    assert.equal(report.checks.sns_subscription.reason, "incomplete_response");
    assert.equal(report.production_ready, false);
    assert.doesNotMatch(run.stdout + run.stderr, /secret-must-not-appear/);
    const calls = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(calls.length, 19);
    assert.deepEqual(calls[0].slice(0, 2), ["sts", "get-caller-identity"]);
    assert.ok(calls.every((args) => args.includes("--no-cli-auto-prompt")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
