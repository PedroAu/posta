// Trust root for this synthetic revision. No caller-selected plan, directory,
// digest or code. A different conversion requires a separately reviewed pin.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pin = 'e69c15b9d009f460e3a9c8f5bf57f88df3c0cee3d3b32c9e474c9b4759ebb9c7';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function read(relative) {
  const path = fileURLToPath(new URL('../../' + relative, import.meta.url));
  if (realpathSync(path) !== path) throw new Error('fixture_path_mismatch');
  return readFileSync(path);
}

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const field of Object.values(value)) freeze(field);
    Object.freeze(value);
  }
  return value;
}

export async function openSyntheticConversionPlan(...unexpected) {
  try {
    if (unexpected.length) throw new Error();
    const bytes = read('docs/qa/story-1-1-2-v0-conversion-plan-20261215.json');
    if (sha(bytes) !== pin) throw new Error();
    const plan = freeze(JSON.parse(bytes));
    for (const [file, digest] of Object.entries(plan.artifacts)) {
      if (sha(read(file)) !== digest) throw new Error();
    }
    const { compileSyntheticConversion } = await import('./legacy-v0-conversion-compiler.mjs');
    const compiled = await compileSyntheticConversion();
    if (!bytes.equals(Buffer.from(JSON.stringify(compiled, null, 2) + '\n'))) throw new Error();
    const { matchesSource, matchesDestination } = await import('./legacy-v0-conversion-audit.mjs');
    return Object.freeze({
      plan, sha256: pin,
      checkSource(db) {
        try { return matchesSource(plan, db); } catch { return false; }
      },
      checkDestination(source, target, witness) {
        try { return matchesDestination(plan, source, target, witness); } catch { return false; }
      },
    });
  } catch {
    throw new Error('synthetic_conversion_unavailable');
  }
}
