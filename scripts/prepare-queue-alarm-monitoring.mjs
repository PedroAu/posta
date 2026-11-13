// Prepare only the monitoring change from the reviewed production template.
// This script does not contact AWS or update a stack.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const [source, destination] = process.argv.slice(2);
if (!source || !destination || process.argv.length !== 4 || source === destination) throw new Error('expected source and destination');
const bytes = readFileSync(source);
if (createHash('sha256').update(bytes).digest('hex') !== 'b1ea620c68beb81ce679471ffa1ed0027240dace1ac27354f1b52537898139de') throw new Error('unreviewed template');
const template = JSON.parse(bytes);
for (const name of ['EventAgeAlarm', 'SubscriptionFailureAlarm']) {
  const properties = template.Resources[name].Properties;
  if (properties.TreatMissingData !== 'missing' || JSON.stringify(properties.AlarmActions) !== JSON.stringify([{ Ref: 'AlarmTopicArn' }]) || Object.hasOwn(properties, 'InsufficientDataActions')) throw new Error('unexpected alarm configuration');
  properties.InsufficientDataActions = [{ Ref: 'AlarmTopicArn' }];
}
const output = `${JSON.stringify(template, null, 2)}\n`;
writeFileSync(destination, output, { flag: 'wx', mode: 0o600 });
process.stdout.write(`${createHash('sha256').update(output).digest('hex')}\n`);
