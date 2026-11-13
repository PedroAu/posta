import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const script = resolve('scripts/posta-host-inspect-app.sh');
const ownDir = '/opt/posta/app/infra/aws';

function run(rows) {
  const dir = mkdtempSync(join(tmpdir(), 'posta-inspect-fake-'));
  const trace = join(dir, 'exec-called');
  writeFileSync(join(dir, 'docker'), `#!/bin/sh
if [ "$1" = ps ]; then printf '%s' "$POSTA_TEST_ROWS"; exit 0; fi
if [ "$1" = exec ]; then printf '%s' "$2" > "$POSTA_TEST_TRACE"; printf 'SEND_ENABLED=false\\nTEST_SEND_ENABLED=false\\n'; exit 0; fi
exit 1
`, { mode: 0o700 });
  try {
    const result = spawnSync('bash', [script], { encoding: 'utf8', timeout: 5000,
      env: { PATH: `${dir}:/usr/bin:/bin`, POSTA_TEST_ROWS: rows, POSTA_TEST_TRACE: trace } });
    assert.equal(result.status, 0, result.stderr);
    return { output: result.stdout, invoked: existsSync(trace) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('host inspection never enters an unrelated, absent, invalid or ambiguous container', () => {
  for (const rows of [
    '', `abcdef012345|other|Up|/another/project\n`, `not-hex|app|Up|${ownDir}\n`,
    `abcdef012345|one|Up|${ownDir}\nfedcba987654|two|Up|${ownDir}\n`,
  ]) {
    const result = run(rows);
    assert.equal(result.invoked, false);
    assert.doesNotMatch(result.output, /SEND_ENABLED=false/);
  }
});

test('host inspection calls the fake container only for one matching container', () => {
  const result = run(`abcdef012345|posta-app|Up|${ownDir}\n`);
  assert.equal(result.invoked, true);
  assert.match(result.output, /SEND_ENABLED=false/);
  assert.match(result.output, /TEST_SEND_ENABLED=false/);
  assert.match(result.output, /can differ from the running application process/);
});
