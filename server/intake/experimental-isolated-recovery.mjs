// Synthetic-only replay of private copies. Supplied callbacks can use network;
// this module does not enforce offline execution. No generation handover,
// independent authority, host fencing or permission to clear dirty/send/ACK.
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createSnsVerifier } from '../ses-events.mjs';
import { requireSynchronousGuard } from './guard-result.mjs';
import { buildExperimentalGenerationHandoverFinalization, buildGenerationHandoverObservation } from './generation-handover.mjs';
import { prepareExperimentalGenerationCopies, stageExperimentalGenerationCopy } from './generation-copy-candidate.mjs';
import { inspectExperimentalGenerationHandoverRecovery } from './experimental-generation-handover-recovery.mjs';
import { createExperimentalGenerationHandoverRunner } from './experimental-generation-handover-runner.mjs';
import { createAsyncCommitExecutor } from './async-commit-executor.mjs';
import { createPrivateOrderedAsyncSpool, createAsyncIntakeCoordinator, createBoundPrivateAsyncRecovery } from './private-async-spool.mjs';

const unavailable = () => new Error('isolated recovery unavailable');
const allowed = () => process.env.NODE_ENV === 'test' && !process.env.AWS_LAMBDA_FUNCTION_NAME;
const fields = ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs'];
const same = (a, b) => fields.every(key => a[key] === b[key]);
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const recoveryOutputs = new WeakMap();
const stagedOutputs = new WeakMap();
const persistedOutputs = new WeakMap();
function shaFile(path) {
  const fd = openSync(path, flags);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.uid !== process.getuid() || (before.mode & 0o077) !== 0 || before.size < 1 || before.size > 134217728) throw unavailable();
    const hash = createHash('sha256'), buffer = Buffer.alloc(65536);
    let total = 0;
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      total += count;
      if (total > 134217728) throw unavailable();
      hash.update(buffer.subarray(0, count));
    }
    if (!same(before, fstatSync(fd)) || !same(before, lstatSync(path)) || total !== before.size) throw unavailable();
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

const fixtureName = 'POSTA_SYNTHETIC_RECOVERY_ONLY';
const fixtureContent = 'posta-synthetic-recovery-v1\n';
function assertSyntheticSource(paths) {
  if (paths.some(path => typeof path !== 'string' || !isAbsolute(path))) throw unavailable();
  const parent = dirname(paths[0]), root = realpathSync(tmpdir());
  if (paths.some(path => dirname(path) !== parent) || dirname(parent) !== root || realpathSync(parent) !== parent ||
      !/^(posta-async-coordinator-|posta-isolated-replay-)/.test(basename(parent))) throw unavailable();
  const dir = lstatSync(parent), markerPath = join(parent, fixtureName);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0) throw unavailable();
  const fd = openSync(markerPath, flags);
  try {
    const before = fstatSync(fd);
    const expectedBytes = Buffer.from(fixtureContent);
    if (!before.isFile() || before.nlink !== 1 || before.uid !== process.getuid() || (before.mode & 0o077) !== 0 || before.size !== expectedBytes.length) throw unavailable();
    const data = Buffer.alloc(expectedBytes.length + 1);
    const count = readSync(fd, data, 0, data.length, 0);
    const after = fstatSync(fd), current = lstatSync(markerPath);
    if (count !== expectedBytes.length || !data.subarray(0, count).equals(expectedBytes) || !same(before, after) || !same(before, current)) throw unavailable();
  } finally { closeSync(fd); }
  // This marker and tmp location reduce accidental misuse; neither proves that
  // bytes or callbacks are synthetic, that the host is isolated, or that a
  // callback cannot contact AWS. The caller must supply synthetic data only.
}

function copySnapshot(source, expected, destination, maxBytes = 134217728) {
  if (!allowed() || typeof source !== 'string' || !isAbsolute(source) || resolve(source) !== source || realpathSync(source) !== source || !/^[a-f0-9]{64}$/.test(expected)) throw unavailable();
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { lstatSync(source + suffix); throw unavailable(); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
  const fd = openSync(source, flags);
  let target;
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > maxBytes || (before.mode & 0o077) !== 0 || before.uid !== process.getuid()) throw unavailable();
    target = openSync(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const hash = createHash('sha256'), buffer = Buffer.alloc(65536);
    let total = 0;
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      total += count;
      if (total > maxBytes) throw unavailable();
      hash.update(buffer.subarray(0, count));
      let offset = 0;
      while (offset < count) {
        const written = writeSync(target, buffer, offset, count - offset);
        if (written <= 0) throw unavailable();
        offset += written;
      }
    }
    fsyncSync(target);
    const after = fstatSync(fd), path = lstatSync(source);
    if (!same(before, after) || !same(before, path) || total !== before.size || hash.digest('hex') !== expected) throw unavailable();
    for (const suffix of ['-wal', '-shm', '-journal']) {
      try { lstatSync(source + suffix); throw unavailable(); }
      catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }
    return { dev: before.dev, ino: before.ino };
  } finally { if (target !== undefined) closeSync(target); closeSync(fd); }
}

function verifySqlite(path) {
  const db = new DatabaseSync(`${pathToFileURL(path).href}?mode=ro&immutable=1`);
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    const result = db.prepare('PRAGMA integrity_check').all();
    if (result.length !== 1 || Object.values(result[0])[0] !== 'ok' || db.prepare('PRAGMA foreign_key_check').get() !== undefined) throw unavailable();
  } finally { db.close(); }
}

export async function runExperimentalIsolatedRecovery({ mainSnapshot, spoolSnapshot, dirtySnapshot, expectedMainSha256, expectedSpoolSha256, expectedDirtySha256,
  spoolOptions, mainExecutorOptions, withGlobalLock, policy, topicArn, region, fetchCertificate, batchSize, maxPasses }) {
  if (!allowed() || !spoolOptions || !mainExecutorOptions || Object.hasOwn(mainExecutorOptions, 'db') || typeof withGlobalLock !== 'function' || typeof fetchCertificate !== 'function' || !Number.isSafeInteger(maxPasses) || maxPasses < 1 || maxPasses > 100) throw unavailable();
  assertSyntheticSource([mainSnapshot, spoolSnapshot, dirtySnapshot]);
  const configuredVerifier = createSnsVerifier({ topicArn, region, fetchCertificate });
  const verifySns = async value => { if (!allowed()) throw unavailable(); await configuredVerifier(value); if (!allowed()) throw unavailable(); };
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'posta-isolated-replay-'));
  const mainPath = join(directory, 'main.sqlite'), spoolPath = join(directory, 'spool.sqlite'), dirtyPath = join(directory, 'generation.dirty');
  writeFileSync(join(directory, fixtureName), fixtureContent, { mode: 0o600, flag: 'wx' });
  let main, executor, spool, coordinator, recovery, cleanupSafe = false, closing;
  const closeAfterDrain = () => {
    if (!closing) closing = (async () => {
      if (recovery) await recovery.close();
      if (coordinator) await coordinator.close(); else if (spool) await spool.close();
      executor?.close(); main?.close();
      return Object.freeze({ localHandlesClosed: true, reconciliationRequired: true, admission: false, ack: false });
    })();
    return closing;
  };
  try {
    const mainIdentity = copySnapshot(mainSnapshot, expectedMainSha256, mainPath);
    const spoolIdentity = copySnapshot(spoolSnapshot, expectedSpoolSha256, spoolPath);
    const dirtyIdentity = copySnapshot(dirtySnapshot, expectedDirtySha256, dirtyPath, 4096);
    const ids = [mainIdentity, spoolIdentity, dirtyIdentity].map(value => `${value.dev}:${value.ino}`);
    if (new Set(ids).size !== ids.length) throw unavailable();
    const raw = readFileSync(dirtyPath, 'utf8');
    const dirty = JSON.parse(raw);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    if (!dirty || Object.keys(dirty).sort().join(',') !== 'boot,generation,invocation,v' || dirty.v !== 1 || !uuid.test(dirty.boot) || !uuid.test(dirty.generation) || !/^[a-f0-9]{32}$/.test(dirty.invocation) || raw !== `${JSON.stringify({ boot: dirty.boot, generation: dirty.generation, invocation: dirty.invocation, v: 1 })}\n` || spoolOptions.generationId !== dirty.generation || mainExecutorOptions.generationId !== dirty.generation || spoolOptions.installationId !== mainExecutorOptions.installationId || spoolOptions.policyVersion !== mainExecutorOptions.policyVersion) throw unavailable();
    verifySqlite(mainPath); verifySqlite(spoolPath);
    if (!allowed()) throw unavailable();
    main = new DatabaseSync(`${pathToFileURL(mainPath).href}?mode=rw`);
    executor = createAsyncCommitExecutor({ ...mainExecutorOptions, db: main });
    spool = createPrivateOrderedAsyncSpool({ ...spoolOptions, spoolPath });
    coordinator = createAsyncIntakeCoordinator({ spool, withGlobalLock, resolveToken() { throw unavailable(); }, verifySns });
    recovery = createBoundPrivateAsyncRecovery({ spool, mainDb: main, getMainRunner: () => executor.run, policy, verifySns, batchSize });
    let passes = 0, examined = 0;
    for (; passes < maxPasses; passes++) {
      if (!allowed()) throw unavailable();
      const result = await recovery.drain();
      if (!allowed() || !result || !Number.isSafeInteger(result.examined) || result.examined < 0 || result.applied !== result.examined || result.quarantined !== 0 || Object.hasOwn(result, 'deferred') || result.clean !== false || result.httpAcknowledgementPermitted !== false || typeof result.remaining !== 'boolean') throw unavailable();
      examined += result.examined;
      if (!result.remaining) {
        await closeAfterDrain();
        cleanupSafe = true;
        const result = Object.freeze({ localReplayComplete: true, passes: passes + 1, examined, artifacts: Object.freeze({ directory, mainPath, spoolPath, dirtyPath }), admission: false, ack: false, productionReady: false, externalRecoveryVerified: false });
        recoveryOutputs.set(result, { generationId: dirty.generation, installationId: spoolOptions.installationId,
          storeId: spoolOptions.storeId, epochId: spoolOptions.epochId, directory: lstatSync(directory),
          entries: [mainPath, spoolPath, dirtyPath].map(path => ({ path, stat: lstatSync(path), sha256: shaFile(path) })), used: false });
        return result;
      }
    }
    throw unavailable();
  } catch (error) {
    if (recovery || coordinator || spool || executor || main) {
      const failure = new Error('isolated recovery requires reconciliation', { cause: error });
      failure.artifacts = Object.freeze({ directory, mainPath, spoolPath, dirtyPath });
      failure.closeAfterDrain = closeAfterDrain;
      throw failure;
    }
    throw error;
  } finally {
    // A failed replay is deliberately not promoted or claimed recoverable.
    // Its private copies remain for controlled inspection; no paths or data
    // are sent to logs. A caller must not infer that outstanding work stopped.
    if (!cleanupSafe && !recovery && !coordinator && !spool && !executor && !main) {
      rmSync(directory, { recursive: true });
    }
  }
}

// Bridge a verified local replay into the existing signed generation-copy
// rehearsal. It does not itself mutate the old source or write the authority;
// supplied callbacks can do either or access the network. It cannot establish
// a host fence or authorize a cutover. The replay object is a
// process-local capability; restart requires the separate protected-copy
// inspection flow with independently supplied anchors.
export async function stageExperimentalRecoveredSpool({ replay, verified, parentDirectory, oldOptions, newIntegrityKey, newPolicyVersion, assertFence }) {
  const state = recoveryOutputs.get(replay);
  if (!allowed() || !state || state.used || typeof assertFence !== 'function' || !oldOptions || !(newIntegrityKey instanceof Uint8Array) || newIntegrityKey.byteLength !== 32) throw unavailable();
  // Reject cloned or unverified handover statements before opening any copy.
  buildGenerationHandoverObservation(verified);
  const handover = verified.handover;
  if (handover.oldGenerationId !== state.generationId || handover.installationId !== state.installationId || handover.storeId !== state.storeId || handover.oldEpochId !== state.epochId ||
      oldOptions.generationId !== state.generationId || oldOptions.installationId !== state.installationId || oldOptions.storeId !== state.storeId || oldOptions.epochId !== state.epochId) throw unavailable();
  state.used = true;
  let source, copies;
  const check = () => {
    if (!allowed()) throw unavailable();
    requireSynchronousGuard(assertFence(), 'isolated recovery unavailable');
    const directory = lstatSync(replay.artifacts.directory);
    if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077) !== 0 || directory.dev !== state.directory.dev || directory.ino !== state.directory.ino) throw unavailable();
    for (const entry of state.entries) {
      const current = lstatSync(entry.path);
      if (!current.isFile() || current.nlink !== 1 || current.uid !== process.getuid() || (current.mode & 0o077) !== 0 || !same(current, entry.stat)) throw unavailable();
    }
    return true;
  };
  const checkDigests = () => { check(); for (const entry of state.entries) if (shaFile(entry.path) !== entry.sha256) throw unavailable(); check(); };
  try {
    checkDigests();
    source = new DatabaseSync(`${pathToFileURL(replay.artifacts.spoolPath).href}?mode=ro`);
    copies = await prepareExperimentalGenerationCopies({ sourceDb: source, parentDirectory, assertFence: check });
    checkDigests();
    const result = await stageExperimentalGenerationCopy({ copies, verified, oldOptions, newIntegrityKey, newPolicyVersion });
    if (result?.staged !== true || result.clean !== false || result.admission !== false || result.ack !== false) throw unavailable();
    source.close(); source = undefined;
    checkDigests();
    const staged = Object.freeze({ staged: true, copies, admission: false, ack: false, productionReady: false, externalRecoveryVerified: false });
    stagedOutputs.set(staged, { verified, parentDirectory, oldOptions, newPolicyVersion, assertFence,
      keyDigest: createHash('sha256').update(newIntegrityKey).digest('hex'), check, checkDigests, transitionAttempted: false });
    return staged;
  } catch (error) {
    const failure = new Error('isolated handover requires reconciliation', { cause: error });
    if (copies) failure.stagingDirectory = copies.directory;
    throw failure;
  } finally { source?.close(); }
}

// Executes the existing conditional handover protocol only against caller
// supplied synthetic dependencies. A transport callback is not sandboxed;
// this test-only bridge cannot establish its destination or a physical fence.
// Any attempt is single-use, including failures and unknown write outcomes.
export async function executeExperimentalRecoveredHandover({ staged, verified, expectedArchiveSha256, oldOptions, newIntegrityKey, newPolicyVersion, write, observe, assertFence }) {
  const state = stagedOutputs.get(staged);
  if (!allowed() || !state || state.transitionAttempted || verified !== state.verified || oldOptions !== state.oldOptions || newPolicyVersion !== state.newPolicyVersion || assertFence !== state.assertFence ||
      !(newIntegrityKey instanceof Uint8Array) || newIntegrityKey.byteLength !== 32 || createHash('sha256').update(newIntegrityKey).digest('hex') !== state.keyDigest ||
      !/^[a-f0-9]{64}$/.test(expectedArchiveSha256) || typeof write !== 'function' || typeof observe !== 'function') throw unavailable();
  state.transitionAttempted = true;
  try {
    state.checkDigests();
    const guard = () => { state.checkDigests(); return true; };
    const recovery = { parentDirectory: state.parentDirectory, directory: staged.copies.directory, expectedArchiveSha256, oldOptions, newIntegrityKey, newPolicyVersion };
    const runner = createExperimentalGenerationHandoverRunner({ verified, recovery, write, observe, assertFence: guard });
    const result = await runner.run();
    const post = await inspectExperimentalGenerationHandoverRecovery({ verified, recovery, observe, assertFence: guard });
    state.checkDigests();
    if (result?.observed !== 'FINALIZATION_RECORDED' || result.clean !== false || result.admission !== false || result.ack !== false || post?.remoteState !== 'FINALIZATION_RECORDED' || post.clean !== false || post.admission !== false || post.ack !== false) throw unavailable();
    return Object.freeze({ observed: result.observed, admission: false, ack: false, productionReady: false, externalRecoveryVerified: false });
  } catch (error) { throw new Error('isolated handover requires reconciliation', { cause: error }); }
}

// A warning does not settle or cancel a transport: the original promise and
// its result remains pending until the supplied callbacks actually settle.
// Neither a Promise nor this in-memory signal keeps the process alive or
// constitutes a durable operational alarm.
function monitorExperimentalHandover(run, warningAfterMs) {
  if (!allowed() || !Number.isSafeInteger(warningAfterMs) || warningAfterMs < 1 || warningAfterMs > 60000) throw unavailable();
  let status = 'running';
  const timer = setTimeout(() => { if (status === 'running') status = 'pending-too-long'; }, warningAfterMs);
  const completion = run().then(
    result => { status = 'finished'; return result; },
    error => { status = 'uncertain'; throw error; },
  ).finally(() => clearTimeout(timer));
  void completion.catch(() => {});
  return Object.freeze({ completion, status: () => Object.freeze({ state: status, admission: false, ack: false }) });
}
export function startExperimentalRecoveredHandover(options, warningAfterMs = 5000) {
  return monitorExperimentalHandover(() => executeExperimentalRecoveredHandover(options), warningAfterMs);
}

// Reuse the existing signed copy+authority observer. The expected archive hash
// must come from an independent protected source; this module cannot verify its
// provenance. No observation permits ACK, send, dirty removal or cutover.
export async function inspectExperimentalRecoveredHandover({ staged, verified, expectedArchiveSha256, oldOptions, newIntegrityKey, newPolicyVersion, observe, assertFence }) {
  const state = stagedOutputs.get(staged);
  if (!allowed() || !state || verified !== state.verified || oldOptions !== state.oldOptions || newPolicyVersion !== state.newPolicyVersion || assertFence !== state.assertFence ||
      !(newIntegrityKey instanceof Uint8Array) || newIntegrityKey.byteLength !== 32 || createHash('sha256').update(newIntegrityKey).digest('hex') !== state.keyDigest ||
      !/^[a-f0-9]{64}$/.test(expectedArchiveSha256) || typeof observe !== 'function') throw unavailable();
  state.checkDigests();
  const guard = () => state.check();
  const observation = await inspectExperimentalGenerationHandoverRecovery({ verified,
    recovery: { parentDirectory: state.parentDirectory, directory: staged.copies.directory, expectedArchiveSha256, oldOptions, newIntegrityKey, newPolicyVersion },
    observe, assertFence: guard });
  state.checkDigests();
  if (!['HANDOVER_RECORDED', 'FINALIZATION_RECORDED', 'UNCERTAIN'].includes(observation?.remoteState) || observation.clean !== false || observation.admission !== false || observation.ack !== false) throw unavailable();
  return Object.freeze({ remoteState: observation.remoteState, admission: false, ack: false, productionReady: false, externalRecoveryVerified: false });
}

// Restart inspection accepts fresh, independently verified signed material;
// process-local replay capabilities are deliberately not reconstructed.
// Expected hashes and the fence callback need independent protection, which
// this synthetic-only helper cannot establish. Callbacks may use the network.
export async function inspectExperimentalPersistedRecovery({ mainSnapshot, spoolSnapshot, dirtySnapshot, expectedMainSha256, expectedSpoolSha256, expectedDirtySha256, verified, recovery, observe, assertFence }) {
  if (!allowed() || typeof observe !== 'function' || typeof assertFence !== 'function' || !recovery) throw unavailable();
  buildGenerationHandoverObservation(verified);
  const paths = [mainSnapshot, spoolSnapshot, dirtySnapshot];
  const hashes = [expectedMainSha256, expectedSpoolSha256, expectedDirtySha256];
  assertSyntheticSource(paths);
  requireSynchronousGuard(assertFence(), 'isolated recovery unavailable');
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'posta-persisted-inspect-'));
  try {
    const copies = paths.map((source, i) => join(directory, `snapshot-${i}`));
    paths.forEach((source, i) => copySnapshot(source, hashes[i], copies[i], i === 2 ? 4096 : 134217728));
    const raw = readFileSync(copies[2], 'utf8'), dirty = JSON.parse(raw);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    if (!dirty || Object.keys(dirty).sort().join(',') !== 'boot,generation,invocation,v' || dirty.v !== 1 || !uuid.test(dirty.boot) || !uuid.test(dirty.generation) || !/^[a-f0-9]{32}$/.test(dirty.invocation) || raw !== `${JSON.stringify({ boot: dirty.boot, generation: dirty.generation, invocation: dirty.invocation, v: 1 })}\n` || dirty.generation !== verified.handover.oldGenerationId) throw unavailable();
    verifySqlite(copies[0]); verifySqlite(copies[1]);
    const check = () => {
      if (!allowed()) throw unavailable();
      requireSynchronousGuard(assertFence(), 'isolated recovery unavailable');
      assertSyntheticSource(paths);
      paths.forEach((path, i) => {
        for (const suffix of ['-wal', '-shm', '-journal']) {
          try { lstatSync(path + suffix); throw unavailable(); }
          catch (error) { if (error?.code !== 'ENOENT') throw error; }
        }
        if (shaFile(path) !== hashes[i]) throw unavailable();
      });
      return true;
    };
    check();
    const observation = await inspectExperimentalGenerationHandoverRecovery({ verified, recovery, observe, assertFence: check });
    check();
    if (!['HANDOVER_RECORDED', 'FINALIZATION_RECORDED', 'UNCERTAIN'].includes(observation?.remoteState) || observation.clean !== false || observation.admission !== false || observation.ack !== false) throw unavailable();
    const result = Object.freeze({ remoteState: observation.remoteState, admission: false, ack: false, productionReady: false, externalRecoveryVerified: false });
    persistedOutputs.set(result, { attempted: false, options: { mainSnapshot, spoolSnapshot, dirtySnapshot, expectedMainSha256, expectedSpoolSha256, expectedDirtySha256, verified, recovery, observe, assertFence } });
    return result;
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

// Restart path: finalization is an explicit, single-use step on a fresh
// inspection capability. Never replays the initial handover write. The
// conditional authority transaction remains essential across process restarts;
// this process-local guard alone cannot prevent another process from writing.
async function finalizeExperimentalPersistedRecovery(inspection, write) {
  const state = persistedOutputs.get(inspection);
  if (!allowed() || !state || state.attempted || inspection.remoteState !== 'HANDOVER_RECORDED' || typeof write !== 'function') throw unavailable();
  state.attempted = true;
  const { verified, assertFence } = state.options;
  try {
    const before = await inspectExperimentalPersistedRecovery(state.options);
    if (before.remoteState !== 'HANDOVER_RECORDED') throw unavailable();
    requireSynchronousGuard(assertFence(), 'isolated recovery unavailable');
    if (!allowed()) throw unavailable();
    const response = await write(buildExperimentalGenerationHandoverFinalization(verified));
    requireSynchronousGuard(assertFence(), 'isolated recovery unavailable');
    if (!allowed() || response?.$metadata?.httpStatusCode !== 200) throw unavailable();
    const after = await inspectExperimentalPersistedRecovery(state.options);
    if (after.remoteState !== 'FINALIZATION_RECORDED') throw unavailable();
    return Object.freeze({ observed: 'FINALIZATION_RECORDED', admission: false, ack: false, productionReady: false, externalRecoveryVerified: false });
  } catch (error) { throw new Error('isolated handover requires reconciliation', { cause: error }); }
}

export function startExperimentalPersistedFinalization({ inspection, write }, warningAfterMs = 5000) {
  return monitorExperimentalHandover(() => finalizeExperimentalPersistedRecovery(inspection, write), warningAfterMs);
}
