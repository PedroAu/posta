// Derive an isolated AWS rehearsal from the exact production candidate.
// This only writes a local file. It never calls AWS or sends a notification.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const [source, destination] = process.argv.slice(2);
if (!source || !destination || process.argv.length !== 4 || source === destination) throw new Error('expected source and destination');
const bytes = readFileSync(source);
const candidateSha256 = createHash('sha256').update(bytes).digest('hex');
// Re-review both the source and this derivation when the candidate changes.
if (candidateSha256 !== 'b1ea620c68beb81ce679471ffa1ed0027240dace1ac27354f1b52537898139de') throw new Error('candidate bytes changed');
const candidate = JSON.parse(bytes);
const resources = candidate.Resources;
const required = ['EventKey', 'EventQueue', 'SubscriptionFailureQueue', 'EventQueuePolicy', 'FailureQueuePolicy', 'EventSubscription', 'EventAgeAlarm', 'SubscriptionFailureAlarm'];
if (!resources || Object.keys(resources).sort().join(',') !== required.sort().join(',') || Object.keys(candidate.Parameters || {}).join(',') !== 'AlarmTopicArn') throw new Error('unexpected production template');
// biome-ignore lint/suspicious/noTemplateCurlyInString: CloudFormation substitutes these placeholders.
const sourceTopic = 'arn:${AWS::Partition}:sns:${AWS::Region}:${AWS::AccountId}:posta-ses-events';
const matchSource = value => value && typeof value === 'object' && Object.keys(value).length === 1 && value['Fn::Sub'] === sourceTopic;
for (const name of ['EventQueuePolicy', 'FailureQueuePolicy']) {
  const condition = resources[name].Properties.PolicyDocument.Statement.find(s => s.Sid === 'AllowPostaEventsTopic')?.Condition?.ArnEquals;
  if (!condition || !matchSource(condition['aws:SourceArn'])) throw new Error('unexpected topic binding');
}
if (!matchSource(resources.EventSubscription.Properties.TopicArn)) throw new Error('unexpected topic binding');
const drill = structuredClone(candidate);
drill.Description = 'ISOLATED SYNTHETIC DRILL: two private topics, encrypted queues, no email and no Posta topic.';
delete drill.Parameters;
drill.Resources.DrillTopic = { Type: 'AWS::SNS::Topic' };
drill.Resources.DrillAlarmTopic = { Type: 'AWS::SNS::Topic' };
const testTopic = { Ref: 'DrillTopic' };
for (const name of ['EventQueuePolicy', 'FailureQueuePolicy']) drill.Resources[name].Properties.PolicyDocument.Statement.find(s => s.Sid === 'AllowPostaEventsTopic').Condition.ArnEquals['aws:SourceArn'] = testTopic;
drill.Resources.EventSubscription.Properties.TopicArn = testTopic;
for (const name of ['EventAgeAlarm', 'SubscriptionFailureAlarm']) {
  if (JSON.stringify(drill.Resources[name].Properties.AlarmActions) !== JSON.stringify([{ Ref: 'AlarmTopicArn' }])) throw new Error('unexpected alarm binding');
  drill.Resources[name].Properties.AlarmActions = [{ Ref: 'DrillAlarmTopic' }];
}
for (const name of ['EventKey', 'EventQueue', 'SubscriptionFailureQueue']) {
  if (drill.Resources[name].DeletionPolicy !== 'Retain' || drill.Resources[name].UpdateReplacePolicy !== 'Retain') throw new Error('unexpected retention policy');
  drill.Resources[name].DeletionPolicy = 'Delete';
  drill.Resources[name].UpdateReplacePolicy = 'Delete';
}
drill.Outputs.DrillTopicArn = { Value: { Ref: 'DrillTopic' } };
drill.Outputs.EventQueueUrl = { Value: { Ref: 'EventQueue' } };
drill.Outputs.SubscriptionFailureQueueUrl = { Value: { Ref: 'SubscriptionFailureQueue' } };
const output = Buffer.from(`${JSON.stringify(drill, null, 2)}\n`);
writeFileSync(destination, output, { flag: 'wx', mode: 0o600 });
process.stdout.write(`${JSON.stringify({ candidateSha256, drillSha256: createHash('sha256').update(output).digest('hex') })}\n`);
