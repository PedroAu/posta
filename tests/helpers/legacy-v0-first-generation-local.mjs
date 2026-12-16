// Disposable AC4 files only. The controller keeps the attempted phase and
// hashes independently. A writer may exit without running a finally block.
import { closeSync, fchmodSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { requireProof, sha } from './legacy-v0-admin-contract.mjs';

function confirm(dir, fd, crash) {
  fsyncSync(fd);
  if (crash === 'file-synced') process.exit(42);
  const parent = openSync(dir, 'r');
  try { fsyncSync(parent); } finally { closeSync(parent); }
  if (crash === 'dir-synced') process.exit(42);
}

export function writePhase(dir, phase, bytes, crash) {
  requireProof(['intent', 'creating', 'main.sqlite', 'created', 'sealed'].includes(phase) && bytes.length > 1);
  if (crash === 'before') process.exit(42);
  const fd = openSync(join(dir, phase), 'wx', phase === 'main.sqlite' ? 0o600 : 0o400);
  try {
    const split = Math.floor(bytes.length / 2);
    writeFileSync(fd, bytes.subarray(0, split));
    if (crash === 'partial') process.exit(42);
    writeFileSync(fd, bytes.subarray(split));
    if (crash === 'written') process.exit(42);
    confirm(dir, fd, crash);
  } finally { closeSync(fd); }
}

export function sealClone(dir, crash) {
  const fd = openSync(join(dir, 'main.sqlite'), 'r');
  try {
    if (crash === 'before') process.exit(42);
    fchmodSync(fd, 0o400);
    if (crash === 'written') process.exit(42);
    confirm(dir, fd, crash);
  } finally { closeSync(fd); }
}

// Also confirm files recovered after a full write with a lost sync result.
// Never truncate, recreate, chmod or otherwise repair a missing/partial phase.
export function confirmPhase(dir, phase, digest, mode) {
  const path = join(dir, phase);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== mode || sha(readFileSync(path)) !== digest) return false;
  const fd = openSync(path, 'r');
  try { confirm(dir, fd); } finally { closeSync(fd); }
  return true;
}
