import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const wrapper = resolve('scripts/posta-host-imds-observe.sh');
const source = readFileSync(wrapper, 'utf8').split("<<'POSTA_IMDS_NODE'\n")[1]?.split('\nPOSTA_IMDS_NODE\n')[0];

async function runNode(code) {
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const status = await new Promise((resolveExit, reject) => { child.on('error', reject); child.on('close', resolveExit); });
  assert.equal(status, 0, stderr);
  return stdout;
}

for (const mode of ['role-present', 'token-denied', 'invalid-token', 'non-ascii-token']) {
  test(`IMDS observer returns aggregate results for ${mode} without exposing bodies`, async () => {
    assert.ok(source);
    const paths = [];
    const server = createServer((request, response) => {
      paths.push([request.method, request.url]);
      if (request.url === '/latest/api/token') {
        if (mode === 'token-denied') { response.statusCode = 403; response.end('private-error'); }
        else response.end(mode === 'invalid-token' ? 'synthetic-token\ninvalid' : mode === 'non-ascii-token' ? Buffer.from([0xe1]) : 'synthetic-secret-token');
      } else if (request.url === '/latest/meta-data/iam/security-credentials/') {
        assert.equal(request.headers['x-aws-ec2-metadata-token'], 'synthetic-secret-token');
        response.end('synthetic-private-role');
      } else { response.statusCode = 404; response.end(); }
    });
    await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    try {
      const code = source.replace("const TARGET = { host: '169.254.169.254', port: 80 };", `const TARGET = { host: '127.0.0.1', port: ${server.address().port} };`);
      assert.notEqual(code, source);
      const output = await runNode(code);
      assert.doesNotMatch(output, /synthetic-secret-token|synthetic-private-role|private-error/);
      assert.deepEqual(JSON.parse(output), mode === 'role-present' ? { token: 'issued', role_listing: 'present' } : { token: 'not_issued', role_listing: 'not_checked' });
      assert.deepEqual(paths, mode === 'role-present' ? [['PUT', '/latest/api/token'], ['GET', '/latest/meta-data/iam/security-credentials/']] : [['PUT', '/latest/api/token']]);
    } finally { await new Promise(resolveClose => server.close(resolveClose)); }
  });
}

test('container ambiguity or absence never starts an exec process', () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-imds-docker-'));
  const docker = join(dir, 'docker'), marker = join(dir, 'exec-marker');
  writeFileSync(docker, `#!/bin/sh
if [ "$1" = ps ]; then
  if [ "$MODE" = ambiguous ]; then printf 'abc123|/opt/posta/app/infra/aws\\ndef456|/opt/posta/app/infra/aws\\n'; fi
  if [ "$MODE" = invalid ]; then printf 'abc123|/opt/posta/app/infra/aws\\n'; fi
  if [ "$MODE" = valid ]; then printf 'abcdef123456|/opt/posta/app/infra/aws\\n'; fi
  exit 0
fi
if [ "$1" = exec ]; then touch "$MARKER"; cat >/dev/null; printf '{"token":"unavailable","role_listing":"not_checked"}\\n'; exit 0; fi
exit 1
`);
  chmodSync(docker, 0o700);
  try {
    for (const mode of ['absent', 'ambiguous', 'invalid']) {
      const result = spawnSync('bash', [wrapper], { env: { ...process.env, PATH: `${dir}:/usr/bin:/bin`, MODE: mode, MARKER: marker }, encoding: 'utf8', timeout: 10000 });
      assert.equal(result.status, 0);
      assert.match(result.stdout, mode === 'absent' ? /matching_running_container_not_observed/ : mode === 'ambiguous' ? /ambiguous_container_no_exec/ : /invalid_container_id/);
      assert.equal(existsSync(marker), false);
    }
    const valid = spawnSync('bash', [wrapper], { env: { ...process.env, PATH: `${dir}:/usr/bin:/bin`, MODE: 'valid', MARKER: marker }, encoding: 'utf8', timeout: 10000 });
    assert.equal(valid.status, 0);
    assert.deepEqual(JSON.parse(valid.stdout), { token: 'unavailable', role_listing: 'not_checked' });
    assert.equal(existsSync(marker), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
