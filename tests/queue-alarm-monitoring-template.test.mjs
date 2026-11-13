import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('alarm monitoring change adds only missing-data actions to both alarms', () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-alarm-monitor-'));
  try {
    const source = 'infra/aws/candidates/sns-event-direct-queue.json';
    const output = join(dir, 'template.json');
    execFileSync(process.execPath, ['scripts/prepare-queue-alarm-monitoring.mjs', source, output]);
    const original = JSON.parse(readFileSync(source, 'utf8'));
    const modified = JSON.parse(readFileSync(output, 'utf8'));
    for (const name of ['EventAgeAlarm', 'SubscriptionFailureAlarm']) {
      assert.deepEqual(modified.Resources[name].Properties.InsufficientDataActions, [{ Ref: 'AlarmTopicArn' }]);
      delete modified.Resources[name].Properties.InsufficientDataActions;
    }
    assert.deepEqual(modified, original);
    assert.throws(() => execFileSync(process.execPath, ['scripts/prepare-queue-alarm-monitoring.mjs', source, output], { stdio: 'ignore' }));
    const changed = join(dir, 'changed.json');
    writeFileSync(changed, `${readFileSync(source, 'utf8')} `);
    assert.throws(() => execFileSync(process.execPath, ['scripts/prepare-queue-alarm-monitoring.mjs', changed, join(dir, 'rejected.json')], { stdio: 'ignore' }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
