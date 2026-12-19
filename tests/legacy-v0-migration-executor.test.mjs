// Story 1.1.2 · Lote E6. Real executor V0 -> 0018 -> first V2 generation ->
// 0019 on synthetic fixtures only. Proves digest gates, source preservation,
// deterministic resumption after a crash at each step, rejection of every
// legacy credential and the rollback reference before any new effect.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_POPULATION_POLICY, INSERTION_ORDER, PHASES, parseArguments, parseCredentialBytes, REPLACED, runExecutor, USAGE, V0_CATALOGUE_SHA256,
  v0CatalogueSha256,
} from '../scripts/legacy-v0-migration-executor.mjs';
import {
  applyOperationalAuthRequest, captureOperationalAuthRequest, discardOperationalAuthPassword, inspectOperationalAuthRequest,
  newOperationalSessionMaterial, readOperationalLoginCandidate, verifyOperationalLoginPassword,
} from '../server/intake/operational-auth-domain.mjs';
import { findSessionUser } from '../server/session-identity.mjs';
import {
  createV0Source, credentialBytes, executor, layout, newCredentials, OLD_JOB_TOKEN, OLD_KEY, OLD_PASSWORD, OLD_SESSION, pinOf, privateRoot,
  runChild, runCli, runOptions, sha,
} from './helpers/legacy-v0-executor-fixture.mjs';
import { runLegacyProbe } from './helpers/legacy-v0-stdin.mjs';

const owner = { ownerEmail: 'owner@example.invalid', tenantId: 'tenant-fixture' };
const reactivation = fileURLToPath(new URL('./helpers/legacy-v0-reactivation-fixture.mjs', import.meta.url));
const fixed = { attempt: '0f0e0d0c-0b0a-4908-8706-050403020100', appliedAt: '2026-12-18T00:00:00.000Z' };

function readOnly(path) {
  const url = new URL(`file://${path}`);
  url.search = '?mode=ro&immutable=1';
  return new DatabaseSync(url, { readOnly: true });
}

function writeAuth(db, request, candidate, material) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = applyOperationalAuthRequest(db, owner, request, candidate, material, null);
    db.exec('COMMIT');
    return result;
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); }
}

async function login(db, operationId, password) {
  const request = captureOperationalAuthRequest({ operation: 'auth.login', operationId, session: '', payload: { email: owner.ownerEmail, password } });
  const candidate = readOperationalLoginCandidate(db, owner, request);
  try {
    if (!await verifyOperationalLoginPassword(request, candidate)) return null;
    const redacted = discardOperationalAuthPassword(request);
    return inspectOperationalAuthRequest(db, owner, redacted, candidate, null) ?? writeAuth(db, redacted, candidate, newOperationalSessionMaterial());
  } finally { candidate?.password_bytes.fill(0); }
}

function inspectSession(db, token, now = Date.now()) {
  const request = captureOperationalAuthRequest({ operation: 'auth.inspect', operationId: randomUUID(), session: token, payload: {} });
  return inspectOperationalAuthRequest(db, owner, request, null, null, now).user;
}

// Login proof on a disposable copy of the sealed 0019 bytes. Only the copy
// loses the V2 capture triggers that refuse writes without a runtime scope.
async function proveNewLogin(root, finalPath, credentials) {
  const copy = join(root, `login-${randomUUID()}.sqlite`);
  copyFileSync(finalPath, copy);
  chmodSync(copy, 0o600);
  const db = new DatabaseSync(copy);
  try {
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name LIKE 'posta_v2_capture_%'").all()) {
      db.exec(`DROP TRIGGER "${name}"`);
    }
    assert.equal(inspectSession(db, OLD_SESSION, Date.parse('2026-12-15T12:00:00Z')), null);
    assert.equal(await login(db, randomUUID(), OLD_PASSWORD), null);
    const id = randomUUID();
    const first = await login(db, id, credentials.password);
    assert.ok(first?.ok && first.cookie.token !== OLD_SESSION);
    const user = inspectSession(db, first.cookie.token);
    assert.ok(user?.id === 'user-fixture' && user.email === owner.ownerEmail);
    assert.equal(inspectSession(db, OLD_SESSION, Date.parse('2026-12-15T12:00:00Z')), null);
    assert.equal(db.prepare('SELECT count(*) n FROM jobs WHERE token=?').get(OLD_JOB_TOKEN).n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM meta WHERE value=?').get(OLD_KEY).n, 0);
  } finally { db.close(); }
}

async function baseline(t) {
  const root = privateRoot(t);
  const source = createV0Source(root);
  const credentials = newCredentials();
  const paths = layout(root, 'baseline');
  const result = await runChild({ options: runOptions(source, paths, fixed), credentials });
  assert.equal(result.result, 'completed', JSON.stringify(result));
  return { root, source, credentials, paths, result };
}

test('E6 constants match the sealed plan, inventory and fixture catalogue', async () => {
  const plan = JSON.parse(readFileSync(new URL('../docs/qa/story-1-1-2-v0-conversion-plan-20261215.json', import.meta.url), 'utf8'));
  assert.deepEqual(INSERTION_ORDER, plan.insertionOrder);
  const replaced = {};
  for (const [table, columns] of Object.entries(plan.transformation)) {
    for (const [column, [, action]] of Object.entries(columns)) {
      if (table === 'sessions') assert.equal(action, 'exclude');
      else if (action !== 'retain') replaced[`${table}.${column}`] = action;
    }
  }
  assert.deepEqual(replaced, { ...REPLACED });
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(readFileSync(new URL('./fixtures/legacy-v0.sql', import.meta.url), 'utf8'));
    assert.equal(v0CatalogueSha256(db), V0_CATALOGUE_SHA256);
  } finally { db.close(); }
  assert.deepEqual(PHASES, ['clone', 'reference', 'convert', 'genesis', 'project', 'complete']);
  assert.ok(Object.isFrozen(DEFAULT_POPULATION_POLICY.domains));
});

test('E6 CLI: credentials only via fd, source untouched, legacy credentials rejected and a repeated run only verifies', async t => {
  const root = privateRoot(t);
  const source = createV0Source(root);
  const before = pinOf(source.path);
  const credentials = newCredentials();
  const paths = layout(root, 'cli');
  const args = ['run', '--source', source.path, '--source-sha256', source.sha256, '--work', paths.work, '--rollback-dir', paths.rollbackDir,
    '--installation-id', 'posta-lab-installation', '--credentials-fd', '3'];
  const first = await runCli(args, credentials);
  assert.equal(first.status, 0, first.raw);
  assert.equal(first.output.result, 'completed');
  for (const secret of Object.values(credentials)) {
    assert.ok(!first.raw.includes(secret));
    for (const name of readdirSync(paths.work).filter(n => n.endsWith('.json'))) assert.ok(!readFileSync(join(paths.work, name), 'utf8').includes(secret));
    for (const name of readdirSync(paths.rollbackDir)) assert.ok(!readFileSync(join(paths.rollbackDir, name), 'utf8').includes(secret));
  }
  assert.deepEqual({ ...first.output, rollbackReference: undefined, digests: undefined, genesis0018: undefined, genesis0019: undefined, attempt: undefined }, {
    result: 'completed', phases: Object.fromEntries(PHASES.map(p => [p, 'built'])), rollbackReference: undefined, digests: undefined,
    genesis0018: undefined, genesis0019: undefined, attempt: undefined, state: 'UNKNOWN', authorityVerified: false,
    activationPermitted: false, migrationSourceEligible: false, selection: false, ack: false, send: false,
  });
  const final = join(paths.work, 'main-0019.sqlite');
  assert.equal(sha(readFileSync(final)), first.output.digests.project);
  assert.equal(sha(readFileSync(join(paths.work, 'v0-clone.sqlite'))), source.sha256);
  const db = readOnly(final);
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM login_operations').get().n, 0);
    assert.equal(findSessionUser(db, OLD_SESSION, 0), undefined);
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='signing_key'").get().value, credentials.signingKey);
    assert.notEqual(db.prepare('SELECT token FROM jobs').get().token, OLD_JOB_TOKEN);
    assert.equal(db.prepare('SELECT count(*) n FROM suppressions').get().n, 1);
    assert.equal(db.prepare('SELECT count(*) n FROM campaign_revision_receipts').get().n, 0);
  } finally { db.close(); }
  await proveNewLogin(root, final, credentials);
  // The 0018 conversion (before V2) also passes the existing first-access probe.
  const converted = readFileSync(join(paths.work, 'main-0018-converted.sqlite'));
  const probe = await runLegacyProbe(reactivation, { image: converted.toString('base64'), targetDigest: sha(converted),
    newPassword: credentials.password, newKey: credentials.signingKey });
  assert.ok(probe.stderr === '' && probe.stdout === 'fixture_only' && probe.status === 0);

  const again = await runCli(args, credentials);
  assert.equal(again.status, 0, again.raw);
  assert.equal(again.output.result, 'verified');
  assert.deepEqual(again.output.digests, first.output.digests);
  assert.deepEqual(pinOf(source.path), before);
  assert.equal(before.mode, 0o400);
});

test('E6 determinism: independent work directories with the same attempt produce identical artifacts', async t => {
  const { root, source, credentials, result } = await baseline(t);
  const other = await runChild({ options: runOptions(source, layout(root, 'twin'), fixed), credentials });
  assert.equal(other.result, 'completed');
  assert.deepEqual(other.digests, result.digests);
  assert.deepEqual(other.genesis0018, result.genesis0018);
  assert.deepEqual(other.genesis0019, result.genesis0019);
  const fresh = await runChild({ options: runOptions(source, layout(root, 'fresh'), { appliedAt: fixed.appliedAt }), credentials });
  assert.equal(fresh.result, 'completed');
  assert.equal(fresh.digests.clone, result.digests.clone);
  assert.notEqual(fresh.digests.project, result.digests.project);
});

const crashPoints = [
  'before-intent', 'recorded-intent',
  ...['clone', 'convert', 'genesis', 'project'].flatMap(p => [`before-${p}`, `staged-${p}`, `renamed-${p}`, `recorded-${p}`]),
  'before-reference', 'recorded-reference', 'convert-uncommitted', 'genesis-uncommitted', 'project-unwritten',
  'before-complete', 'recorded-complete',
];

test('E6 crash at each step: a new process resumes to byte-identical artifacts without touching the source', async t => {
  const { root, source, credentials, result } = await baseline(t);
  const pristine = pinOf(source.path);
  assert.equal(crashPoints.length, 25);
  for (const [index, crashAt] of crashPoints.entries()) {
    const paths = layout(root, `crash-${index}`);
    const options = runOptions(source, paths, fixed);
    assert.equal((await runChild({ options, credentials, crashAt })).result, 'crashed');
    const resumed = await runChild({ options, credentials });
    assert.equal(resumed.result, crashAt === 'recorded-complete' ? 'verified' : 'completed', `${crashAt}: ${JSON.stringify(resumed)}`);
    assert.deepEqual(resumed.digests, result.digests, crashAt);
    assert.deepEqual(resumed.genesis0019, result.genesis0019, crashAt);
    assert.ok(!existsSync(join(paths.work, 'staging')) || readdirSync(join(paths.work, 'staging')).length === 0, crashAt);
  }
  // A second crash during the resumption of an earlier crash also converges.
  const paths = layout(root, 'double');
  const options = runOptions(source, paths, fixed);
  assert.equal((await runChild({ options, credentials, crashAt: 'renamed-convert' })).result, 'crashed');
  assert.equal((await runChild({ options, credentials, crashAt: 'genesis-uncommitted' })).result, 'crashed');
  assert.deepEqual((await runChild({ options, credentials })).digests, result.digests);
  assert.deepEqual(pinOf(source.path), pristine);
});

test('E6 digest and credential gates refuse before any write and never repair', async t => {
  const root = privateRoot(t);
  const source = createV0Source(root);
  const credentials = newCredentials();

  const wrong = layout(root, 'wrong');
  const mismatch = await runChild({ options: runOptions(source, wrong, { sourceSha256: '0'.repeat(64) }), credentials });
  assert.deepEqual(mismatch, { result: 'refused', reason: 'source_digest_mismatch' });
  assert.ok(!existsSync(join(wrong.work, 'intent.json')));

  writeFileSync(`${source.path}-wal`, '');
  const sidecar = await runChild({ options: runOptions(source, layout(root, 'wal')), credentials });
  assert.deepEqual(sidecar, { result: 'refused', reason: 'source_unavailable' });
  unlinkSync(`${source.path}-wal`);

  // A 0018 database (or any non-V0 catalogue) never enters the V0 route.
  const base = await runChild({ options: runOptions(source, layout(root, 'base'), fixed), credentials });
  assert.equal(base.result, 'completed');
  const other = { path: join(root, 'base-work', 'main-0018-converted.sqlite'), sha256: base.digests.convert };
  assert.deepEqual(await runChild({ options: runOptions(other, layout(root, 'v2src')), credentials }),
    { result: 'refused', reason: 'population_refused:catalog_mismatch' });

  // Clone altered between phases: refused, not rebuilt.
  const tamper = layout(root, 'tamper');
  const tamperOptions = runOptions(source, tamper, fixed);
  assert.equal((await runChild({ options: tamperOptions, credentials, crashAt: 'recorded-clone' })).result, 'crashed');
  const clone = join(tamper.work, 'v0-clone.sqlite');
  chmodSync(clone, 0o600);
  const bytes = readFileSync(clone);
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(clone, bytes);
  chmodSync(clone, 0o400);
  assert.deepEqual(await runChild({ options: tamperOptions, credentials }), { result: 'refused', reason: 'artifact_changed' });

  // Different credentials on resume: refused before any phase.
  const resume = layout(root, 'resume');
  const resumeOptions = runOptions(source, resume, fixed);
  assert.equal((await runChild({ options: resumeOptions, credentials, crashAt: 'recorded-convert' })).result, 'crashed');
  assert.deepEqual(await runChild({ options: resumeOptions, credentials: newCredentials() }), { result: 'refused', reason: 'credential_mismatch' });
  assert.deepEqual(await runChild({ options: { ...resumeOptions, installationId: 'other' }, credentials }), { result: 'refused', reason: 'intent_mismatch' });

  // Reusing the legacy password is refused at conversion.
  const reused = await runChild({ options: runOptions(source, layout(root, 'reuse')), credentials: { ...newCredentials(), password: OLD_PASSWORD } });
  assert.deepEqual(reused, { result: 'refused', reason: 'password_reused' });

  // A secret visible in argv or environment is refused before any file exists.
  const exposed = layout(root, 'exposed');
  await assert.rejects(runExecutor({ ...runOptions(source, exposed), credentials, argv: ['node', credentials.signingKey], env: {} }),
    { code: 'credential_exposed' });
  await assert.rejects(runExecutor({ ...runOptions(source, exposed), credentials, argv: [], env: { X: credentials.password } }),
    { code: 'credential_exposed' });
  assert.ok(!existsSync(exposed.work));

  // A value outside the approved domain keeps the route closed.
  const root2 = privateRoot(t);
  const odd = createV0Source(root2, db => db.exec("UPDATE contacts SET status='active'; DELETE FROM suppressions"));
  assert.deepEqual(await runChild({ options: runOptions(odd, layout(root2, 'odd')), credentials }),
    { result: 'refused', reason: 'population_refused:value_domain_pending' });

  // Source changed after the intent: resume refused (the source is the reference).
  const moved = layout(root, 'moved');
  const movedOptions = runOptions(source, moved, fixed);
  assert.equal((await runChild({ options: movedOptions, credentials, crashAt: 'recorded-reference' })).result, 'crashed');
  const original = readFileSync(source.path);
  chmodSync(source.path, 0o600);
  writeFileSync(source.path, original);
  chmodSync(source.path, 0o400);
  assert.deepEqual(await runChild({ options: movedOptions, credentials }), { result: 'refused', reason: 'source_changed' });
});

test('E6 work directory exclusion: a held lock refuses a second executor', async t => {
  const root = privateRoot(t);
  const source = createV0Source(root);
  const credentials = newCredentials();
  const paths = layout(root, 'locked');
  assert.equal((await runChild({ options: runOptions(source, paths, fixed), credentials, crashAt: 'recorded-clone' })).result, 'crashed');
  const lock = new DatabaseSync(join(paths.work, 'executor.lock'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
    assert.deepEqual(await runChild({ options: runOptions(source, paths, fixed), credentials }), { result: 'refused', reason: 'work_locked' });
  } finally { lock.exec('ROLLBACK'); lock.close(); }
  assert.equal((await runChild({ options: runOptions(source, paths, fixed), credentials })).result, 'completed');
});

test('E6 rollback reference restores the pre-migration image only before a new effect', async t => {
  const { root, source, credentials, paths, result } = await baseline(t);
  const pristine = pinOf(source.path);
  const reference = JSON.parse(readFileSync(result.rollbackReference, 'utf8'));
  assert.equal(reference.state, 'PRE_MIGRATION');
  assert.equal(reference.source.sha256, source.sha256);
  const candidateRef = JSON.parse(readFileSync(join(paths.rollbackDir, `${fixed.attempt}.candidate.json`), 'utf8'));
  assert.equal(candidateRef.candidate.sha256, result.digests.project);

  // Registered active copy still identical to the sealed candidate: quiet.
  const active = join(root, 'active.sqlite');
  copyFileSync(join(paths.work, 'main-0019.sqlite'), active);
  chmodSync(active, 0o600);
  assert.equal((await runChild({ command: 'register-active', options: { work: paths.work, rollbackDir: paths.rollbackDir, active } })).result, 'active_registered');
  assert.deepEqual(await runChild({ command: 'rollback', options: { work: paths.work, rollbackDir: paths.rollbackDir, restoreTo: join(root, 'restored-none.sqlite'), active: 'none' } }),
    { result: 'refused', reason: 'rollback_active_mismatch' });
  const quiet = await runChild({ command: 'rollback', options: { work: paths.work, rollbackDir: paths.rollbackDir, restoreTo: join(root, 'restored-probe.sqlite'), active } });
  assert.equal(quiet.result, 'rolled_back');
  assert.deepEqual([quiet.restoredSha256, quiet.from], [source.sha256, 'source']);

  // A different attempt in its own directory for the refusal path.
  const second = layout(root, 'effects');
  const done = await runChild({ options: runOptions(source, second), credentials });
  assert.equal(done.result, 'completed');
  const live = join(root, 'live.sqlite');
  copyFileSync(join(second.work, 'main-0019.sqlite'), live);
  chmodSync(live, 0o600);
  assert.equal((await runChild({ command: 'register-active', options: { work: second.work, rollbackDir: second.rollbackDir, active: live } })).result, 'active_registered');
  const db = new DatabaseSync(live);
  try {
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name LIKE 'posta_v2_capture_%'").all()) db.exec(`DROP TRIGGER "${name}"`);
    db.prepare("INSERT INTO suppressions(tenant,email,created) VALUES('tenant-fixture','new@example.invalid','2026-12-18T01:00:00.000Z')").run();
  } finally { db.close(); }
  const restoreTo = join(root, 'restored-effects.sqlite');
  assert.deepEqual(await runChild({ command: 'rollback', options: { work: second.work, rollbackDir: second.rollbackDir, restoreTo, active: live } }),
    { result: 'refused', reason: 'new_effects_reconciliation_required' });
  assert.ok(!existsSync(restoreTo));
  // Omitting --active, or declaring 'none' while a copy is registered, is refused.
  assert.deepEqual(await runChild({ command: 'rollback', options: { work: second.work, rollbackDir: second.rollbackDir, restoreTo } }),
    { result: 'refused', reason: 'rollback_active_required' });
  assert.deepEqual(await runChild({ command: 'rollback', options: { work: second.work, rollbackDir: second.rollbackDir, restoreTo, active: 'none' } }),
    { result: 'refused', reason: 'rollback_active_mismatch' });
  // Sealed candidate altered: also refused.
  const candidate = join(second.work, 'main-0019.sqlite');
  chmodSync(candidate, 0o600);
  assert.deepEqual(await runChild({ command: 'rollback', options: { work: second.work, rollbackDir: second.rollbackDir, restoreTo, active: live } }),
    { result: 'refused', reason: 'new_effects_reconciliation_required' });
  chmodSync(candidate, 0o400);
  // Undo the new effect on the registered copy (back to the candidate bytes).
  chmodSync(live, 0o600);
  writeFileSync(live, readFileSync(candidate));

  // Quiet rollback: restores the exact source bytes, is repeatable after a
  // lost reply and closes the attempt for any later run.
  const restored = join(root, 'restored.sqlite');
  const rolled = await runChild({ command: 'rollback', options: { work: second.work, rollbackDir: second.rollbackDir, restoreTo: restored, active: live } });
  assert.deepEqual([rolled.result, rolled.restoredSha256, rolled.from, rolled.repeated], ['rolled_back', source.sha256, 'source', false]);
  assert.equal(JSON.parse(readFileSync(join(second.rollbackDir, `${rolled.attempt}.rolled-back.json`), 'utf8')).from, 'source');
  assert.equal(sha(readFileSync(restored)), source.sha256);
  const repeated = await runChild({ command: 'rollback', options: { work: second.work, rollbackDir: second.rollbackDir, restoreTo: restored, active: live } });
  assert.deepEqual([repeated.result, repeated.repeated], ['rolled_back', true]);
  assert.deepEqual(await runChild({ options: runOptions(source, second), credentials }), { result: 'refused', reason: 'attempt_rolled_back' });
  // A retired attempt cannot register a new active copy.
  assert.deepEqual(await runChild({ command: 'register-active', options: { work: second.work, rollbackDir: second.rollbackDir, active: live } }),
    { result: 'refused', reason: 'attempt_rolled_back' });
  const restoredDb = readOnly(restored);
  try {
    // Pre-migration state: V0 catalogue, the old session and the old key.
    assert.equal(v0CatalogueSha256(restoredDb), V0_CATALOGUE_SHA256);
    assert.equal(restoredDb.prepare('SELECT token FROM sessions').get().token, OLD_SESSION);
  } finally { restoredDb.close(); }

  // Interrupted before the 0019 candidate: the reference already restores;
  // with the source itself altered, the verified private clone is used.
  const early = layout(root, 'early');
  const earlyOptions = runOptions(source, early, { attempt: randomUUID() });
  assert.equal((await runChild({ options: earlyOptions, credentials, crashAt: 'recorded-convert' })).result, 'crashed');
  const early2 = layout(root, 'early-noref');
  assert.equal((await runChild({ options: runOptions(source, early2), credentials, crashAt: 'recorded-clone' })).result, 'crashed');
  assert.deepEqual(await runChild({ command: 'rollback', options: { work: early2.work, rollbackDir: early2.rollbackDir, restoreTo: join(root, 'x.sqlite'), active: 'none' } }),
    { result: 'refused', reason: 'rollback_reference_missing' });
  assert.deepEqual(pinOf(source.path), pristine);
  chmodSync(source.path, 0o600);
  const tweaked = new DatabaseSync(source.path);
  try { tweaked.exec("UPDATE meta SET value='changed-after-cut'"); } finally { tweaked.close(); }
  chmodSync(source.path, 0o400);
  const earlyRollback = { work: early.work, rollbackDir: early.rollbackDir, restoreTo: join(root, 'from-clone.sqlite'), active: 'none' };
  assert.deepEqual(await runChild({ command: 'rollback', options: earlyRollback }), { result: 'refused', reason: 'source_changed_since_cut' });
  assert.ok(!existsSync(earlyRollback.restoreTo));
  const fallback = await runChild({ command: 'rollback', options: { ...earlyRollback, allowCloneFallback: 'yes' } });
  assert.deepEqual([fallback.result, fallback.restoredSha256, fallback.from], ['rolled_back', source.sha256, 'clone']);
});

test('E6 CLI argument and credential parsing refuse secrets in arguments and malformed input', () => {
  assert.throws(() => parseArguments(['run', '--password', 'x']), { code: 'usage' });
  assert.throws(() => parseArguments(['run', '--source']), { code: 'usage' });
  assert.throws(() => parseArguments(['explode']), { code: 'usage' });
  assert.equal(parseArguments(['run', '--credentials-fd', '3']).credentialsFd, 3);
  const valid = newCredentials();
  assert.deepEqual({ ...parseCredentialBytes(Buffer.from(credentialBytes(valid))) }, valid);
  for (const bad of [
    `${valid.password}\n${valid.signingKey}\n`, `short\n${valid.signingKey}\n${valid.lineageSecret}\n`,
    `${valid.password}\n${valid.signingKey.toUpperCase()}\n${valid.lineageSecret}\n`,
    `${valid.password}\n${valid.signingKey}\n${valid.signingKey}\n`, ` ${valid.password}\n${valid.signingKey}\n${valid.lineageSecret}\n`,
  ]) assert.throws(() => parseCredentialBytes(Buffer.from(bad)), { code: 'credentials_malformed' });
});

test('E6 jobs.token: possibly delivered jobs are refused and an embedded legacy token blocks the conversion', async t => {
  const root = privateRoot(t);
  const credentials = newCredentials();
  // QA probe: an SES job keeps /u/<token> in recipients' mailboxes.
  const delivered = createV0Source(root, db => db.prepare("UPDATE jobs SET mode='ses', html=?").run(`<a href="https://x.invalid/u/${OLD_JOB_TOKEN}">sair</a>`));
  const paths = layout(root, 'delivered');
  assert.deepEqual(await runChild({ options: runOptions(delivered, paths), credentials }),
    { result: 'refused', reason: 'population_refused:delivered_job_token_decision_pending' });
  assert.ok(!existsSync(join(paths.work, 'intent.json')) || !existsSync(join(paths.work, 'main-0018-converted.sqlite')));
  // A local job whose html embeds its legacy token: substring check refuses.
  const root2 = privateRoot(t);
  const embedded = createV0Source(root2, db => db.prepare('UPDATE jobs SET html=?').run(`<p>fixture <a href="/u/${OLD_JOB_TOKEN}">x</a></p>`));
  const paths2 = layout(root2, 'embedded');
  assert.deepEqual(await runChild({ options: runOptions(embedded, paths2), credentials }), { result: 'refused', reason: 'legacy_token_survives' });
  assert.ok(!existsSync(join(paths2.work, 'main-0018-converted.sqlite')));
});

const pty = fileURLToPath(new URL('./helpers/legacy-v0-executor-pty.py', import.meta.url));
function ceremony(args, chunks, close = false) {
  const child = spawnSync('python3', [pty], { encoding: 'utf8', timeout: 90_000,
    input: JSON.stringify({ argv: [process.execPath, '--no-warnings', executor, ...args], env: { PATH: process.env.PATH, TMPDIR: tmpdir() }, chunks, close, timeout: 60 }) });
  assert.equal(child.status, 0, child.stderr);
  const out = JSON.parse(child.stdout);
  assert.equal(out.timedOut, false);
  // The JSON reply may follow a prompt on the same terminal line.
  const at = out.output.lastIndexOf('{"result"');
  return { ...out, result: at < 0 ? null : JSON.parse(out.output.slice(at).split(/\r?\n/)[0]) };
}

test('E6 interactive ceremony through a pseudo-terminal: pasted lines, re-entry, no echo, EOF without hanging', async t => {
  const root = privateRoot(t);
  const source = createV0Source(root);
  const c = newCredentials();
  const argsFor = name => {
    const paths = layout(root, name);
    return ['run', '--source', source.path, '--source-sha256', source.sha256, '--work', paths.work, '--rollback-dir', paths.rollbackDir,
      '--installation-id', 'posta-lab-installation'];
  };
  // Six lines pasted at once with CRLF: every line reaches its own prompt.
  const pasted = ceremony(argsFor('tty-ok'), [`${c.password}\r\n${c.password}\r\n${c.signingKey}\r\n${c.signingKey}\r\n${c.lineageSecret}\r\n${c.lineageSecret}\r\n`]);
  assert.equal(pasted.status, 0, pasted.output);
  assert.equal(pasted.result.result, 'completed');
  for (const secret of Object.values(c)) assert.ok(!pasted.output.includes(secret));
  // Typed separately with CR only, wrong key re-entry: refused.
  const other = newCredentials().signingKey;
  const mismatch = ceremony(argsFor('tty-key'), [`${c.password}\r`, `${c.password}\r`, `${c.signingKey}\r`, `${other}\r`]);
  assert.deepEqual([mismatch.status, mismatch.result?.reason], [2, 'ceremony_key_mismatch']);
  const secretMismatch = ceremony(argsFor('tty-secret'), [`${c.password}\n${c.password}\n${c.signingKey}\n${c.signingKey}\n${c.lineageSecret}\n${other}\n`]);
  assert.deepEqual([secretMismatch.status, secretMismatch.result?.reason], [2, 'ceremony_secret_mismatch']);
  // Ctrl-D at an empty prompt and a closed terminal both end the ceremony.
  const eof = ceremony(argsFor('tty-eof'), [`${c.password}\r`, '\u0004']);
  assert.deepEqual([eof.status, eof.result?.reason], [2, 'ceremony_aborted']);
  const hangup = ceremony(argsFor('tty-hup'), [`${c.password}\r`], true);
  assert.notEqual(hangup.status, 0);
  assert.ok(!existsSync(join(root, 'tty-hup-work', 'intent.json')));
});

test('E6 legacy secrets shorter than 32 characters close the route', async t => {
  const credentials = newCredentials();
  for (const [name, sql] of [
    ['session', "UPDATE sessions SET token='short-session-token'"],
    ['job', "UPDATE jobs SET token='token-fixture'"],
    ['meta', "UPDATE meta SET value='fixture-not-a-secret'"],
    ['password', "UPDATE users SET password='!'"],
  ]) {
    const root = privateRoot(t);
    const source = createV0Source(root, db => db.exec(sql));
    const paths = layout(root, name);
    assert.deepEqual(await runChild({ options: runOptions(source, paths), credentials }),
      { result: 'refused', reason: 'population_refused:legacy_secret_too_short' }, name);
    assert.ok(!existsSync(join(paths.work, 'main-0018-converted.sqlite')), name);
  }
});

test('E6 CLI help states that --active none is an unverified operator declaration', async () => {
  assert.match(USAGE, /--active none é apenas uma declaração do operador/);
  assert.match(USAGE, /register-active.*\n.*ANTES de instalá-la/);
  const handle = spawnSync(process.execPath, ['--no-warnings', executor, 'help'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.deepEqual([handle.status, handle.stdout, handle.stderr], [0, USAGE, '']);
});
