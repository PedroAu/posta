// Candidate local preparation only. It neither rotates a journal nor switches
// files, and cannot attest the caller's fence, backup durability or authority.
import { createHash } from 'node:crypto';
import { constants, createReadStream, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { requireSynchronousGuard } from './guard-result.mjs';
import { createAsyncCommitExecutor } from './async-commit-executor.mjs';
import { FRESHNESS_JOURNAL_SCHEMA } from './journal-schema.mjs';

const failure = () => new Error('generation copy unavailable');
const preparedCopies = new WeakMap();

export async function prepareExperimentalGenerationCopies({ sourceDb, parentDirectory, assertFence }) {
  if (process.env.NODE_ENV === 'production' || !sourceDb || sourceDb.isTransaction !== false || typeof assertFence !== 'function' || !isAbsolute(parentDirectory || '') || typeof process.getuid !== 'function') throw failure();
  const canonical = realpathSync(parentDirectory);
  if (canonical !== resolve(parentDirectory)) throw failure();
  const parent = lstatSync(canonical);
  if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid() || (parent.mode & 0o077) !== 0) throw failure();
  const directory = mkdtempSync(join(canonical, 'posta-generation-'));
  const dir = lstatSync(directory);
  const archivePath = join(directory, 'archive.sqlite');
  const stagedPath = join(directory, 'staged.sqlite');
  let archiveDb;
  const fence = () => {
    if (process.env.NODE_ENV === 'production' || sourceDb.isTransaction !== false) throw failure();
    requireSynchronousGuard(assertFence(), 'generation copy unavailable', false);
    const currentParent = lstatSync(canonical), currentDir = lstatSync(directory);
    if (currentParent.dev !== parent.dev || currentParent.ino !== parent.ino || !currentParent.isDirectory() || currentParent.uid !== process.getuid() || (currentParent.mode & 0o077) !== 0 || currentDir.dev !== dir.dev || currentDir.ino !== dir.ino || !currentDir.isDirectory() || currentDir.uid !== process.getuid() || (currentDir.mode & 0o077) !== 0) throw failure();
  };
  const reserve = path => { const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); closeSync(fd); };
  const checkFile = path => {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd), entry = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 || stat.dev !== entry.dev || stat.ino !== entry.ino) throw failure();
      fsyncSync(fd);
    } finally { closeSync(fd); }
  };
  const digest = async path => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })) { fence(); hash.update(chunk); }
    return hash.digest('hex');
  };
  try {
    fence(); reserve(archivePath); reserve(stagedPath);
    await backup(sourceDb, archivePath);
    fence(); checkFile(archivePath);
    archiveDb = new DatabaseSync(archivePath, { readOnly: true });
    const integrity = archiveDb.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || Object.values(integrity[0])[0] !== 'ok') throw failure();
    await backup(archiveDb, stagedPath);
    archiveDb.close(); archiveDb = undefined;
    fence(); checkFile(stagedPath);
    const archiveSha256 = await digest(archivePath), stagedSha256 = await digest(stagedPath);
    fence();
    if (archiveSha256 !== stagedSha256) throw failure();
    const dirFd = openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    fence();
    const result = Object.freeze({ directory, archivePath, stagedPath, sha256: archiveSha256, clean: false, admission: false, ack: false });
    preparedCopies.set(result, { fence, archive: lstatSync(archivePath), staged: lstatSync(stagedPath), used: false });
    return result;
  } catch {
    const error = failure();
    // Keep a private partial copy for explicit inspection or cleanup.
    error.stagingDirectory = directory;
    throw error;
  } finally { archiveDb?.close(); }
}

// Operates only on the branded staged file generated above. This is a
// laboratory rehearsal, not an atomic cutover or a physical fence.
export async function stageExperimentalGenerationCopy({ copies, verified, oldOptions, newIntegrityKey, newPolicyVersion }) {
  const state = preparedCopies.get(copies);
  if (process.env.NODE_ENV === 'production' || !state || state.used || !oldOptions || !(newIntegrityKey instanceof Uint8Array) || newIntegrityKey.byteLength !== 32) throw failure();
  state.used = true;
  let db, oldExecutor, newExecutor;
  const check = () => {
    state.fence();
    for (const [path, initial] of [[copies.archivePath, state.archive], [copies.stagedPath, state.staged]]) {
      const current = lstatSync(path);
      if (!current.isFile() || current.nlink !== 1 || current.uid !== process.getuid() || (current.mode & 0o077) !== 0 || current.dev !== initial.dev || current.ino !== initial.ino) throw failure();
    }
  };
  const digest = async path => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })) { check(); hash.update(chunk); }
    return hash.digest('hex');
  };
  try {
    check();
    if (await digest(copies.archivePath) !== copies.sha256 || await digest(copies.stagedPath) !== copies.sha256) throw failure();
    check();
    db = new DatabaseSync(copies.stagedPath);
    const guard = () => { check(); return true; };
    oldExecutor = createAsyncCommitExecutor({ ...oldOptions, db, assertFence: guard, orderedSpool: true });
    await oldExecutor.inspectGenerationHandover(verified, { newIntegrityKey, newPolicyVersion });
    check();
    oldExecutor.close(); oldExecutor = undefined;
    db.exec('BEGIN IMMEDIATE');
    try {
      guard();
      db.exec('DROP TABLE posta_freshness_head');
      db.exec('DROP TABLE posta_freshness_log');
      db.exec(FRESHNESS_JOURNAL_SCHEMA.head);
      db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
      const genesis = verified.handover.newGenesis;
      db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position, genesis.version, genesis.commitment, genesis.snapshot);
      guard();
      db.exec('COMMIT');
    } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
    const p = verified.handover;
    newExecutor = createAsyncCommitExecutor({ ...oldOptions, db, assertFence: guard, generationId: p.newGenerationId, epochId: p.newEpochId, policyVersion: newPolicyVersion, integrityKey: newIntegrityKey, genesis: p.newGenesis, orderedSpool: true });
    await newExecutor.inspectNewGenerationHandover(verified);
    newExecutor.close(); newExecutor = undefined;
    db.close(); db = undefined;
    check();
    if (existsSync(`${copies.stagedPath}-wal`) || await digest(copies.archivePath) !== copies.sha256) throw failure();
    const fd = openSync(copies.stagedPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
    check();
    return Object.freeze({ staged: true, clean: false, admission: false, ack: false });
  } catch { throw failure(); }
  finally { oldExecutor?.close(); newExecutor?.close(); db?.close(); }
}

// Reopen previously staged files without relying on the in-memory brand.
// The archive hash must come from independently protected storage; a hash
// read from the same directory is not an independent trust anchor.
export async function inspectExperimentalRecoveredGenerationCopy({ parentDirectory, directory, expectedArchiveSha256, verified, oldOptions, newIntegrityKey, newPolicyVersion, assertFence }) {
  if (process.env.NODE_ENV === 'production' || !isAbsolute(parentDirectory || '') || !isAbsolute(directory || '') || !/^[a-f0-9]{64}$/.test(expectedArchiveSha256 || '') || typeof assertFence !== 'function' || !oldOptions || !(newIntegrityKey instanceof Uint8Array) || newIntegrityKey.byteLength !== 32 || typeof process.getuid !== 'function') throw failure();
  let db, executor;
  try {
    const parentPath = realpathSync(parentDirectory), dirPath = realpathSync(directory);
    if (parentPath !== resolve(parentDirectory) || dirPath !== resolve(directory) || dirname(dirPath) !== parentPath || !/^posta-generation-[A-Za-z0-9]+$/.test(basename(dirPath))) throw failure();
    const parent = lstatSync(parentPath), dir = lstatSync(dirPath);
    const archive = join(dirPath, 'archive.sqlite'), staged = join(dirPath, 'staged.sqlite');
    const archiveStat = lstatSync(archive), stagedStat = lstatSync(staged);
    const privateEntry = value => value.uid === process.getuid() && (value.mode & 0o077) === 0;
    if (!parent.isDirectory() || !dir.isDirectory() || !privateEntry(parent) || !privateEntry(dir) || !archiveStat.isFile() || !stagedStat.isFile() || !privateEntry(archiveStat) || !privateEntry(stagedStat) || archiveStat.nlink !== 1 || stagedStat.nlink !== 1 || (archiveStat.dev === stagedStat.dev && archiveStat.ino === stagedStat.ino)) throw failure();
    const check = () => {
      if (process.env.NODE_ENV === 'production') throw failure();
      requireSynchronousGuard(assertFence(), 'generation copy unavailable', false);
      for (const [path, original] of [[parentPath, parent], [dirPath, dir], [archive, archiveStat], [staged, stagedStat]]) {
        const current = lstatSync(path);
        if (current.dev !== original.dev || current.ino !== original.ino || !privateEntry(current) || (current.isFile() && current.nlink !== 1)) throw failure();
      }
      if (existsSync(`${archive}-wal`) || existsSync(`${staged}-wal`)) throw failure();
      return true;
    };
    const digest = async path => {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })) { check(); hash.update(chunk); }
      return hash.digest('hex');
    };
    check();
    if (await digest(archive) !== expectedArchiveSha256) throw failure();
    const stagedHash = await digest(staged);
    check();
    db = new DatabaseSync(archive, { readOnly: true });
    executor = createAsyncCommitExecutor({ ...oldOptions, db, assertFence: check, orderedSpool: true });
    await executor.inspectGenerationHandover(verified, { newIntegrityKey, newPolicyVersion });
    executor.close(); executor = undefined; db.close(); db = undefined;
    check();
    db = new DatabaseSync(staged, { readOnly: true });
    const p = verified.handover;
    executor = createAsyncCommitExecutor({ ...oldOptions, db, assertFence: check, generationId: p.newGenerationId, epochId: p.newEpochId, policyVersion: newPolicyVersion, integrityKey: newIntegrityKey, genesis: p.newGenesis, orderedSpool: true });
    await executor.inspectNewGenerationHandover(verified);
    executor.close(); executor = undefined; db.close(); db = undefined;
    check();
    if (await digest(archive) !== expectedArchiveSha256 || await digest(staged) !== stagedHash) throw failure();
    check();
    return Object.freeze({ archiveAndStagedMatch: true, clean: false, admission: false, ack: false });
  } catch { throw failure(); }
  finally { executor?.close(); db?.close(); }
}
