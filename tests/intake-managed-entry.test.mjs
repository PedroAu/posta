import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openManagedIntake } from "../server/intake/managed-intake.mjs";

test("managed intake remains closed before reading configuration or touching files", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-closed-intake-"));
  const path = join(dir, "existing.sqlite");
  let invoked = 0;
  try {
    writeFileSync(path, "fixture data", { mode: 0o600, flag: "wx" });
    const before = statSync(path, { bigint: true });
    const request = new Proxy({
      db: { exec() { invoked++; } },
      spoolPath: path,
      mainPath: join(dir, "missing.sqlite"),
      verifyFence() { invoked++; return { valid: true }; },
      withLock() { invoked++; },
      proof: "fake",
      fake: true,
    }, { get(target, property, receiver) { invoked++; return Reflect.get(target, property, receiver); }, ownKeys(target) { invoked++; return Reflect.ownKeys(target); } });
    assert.throws(() => openManagedIntake(request), /^Error: managed intake unavailable$/);
    assert.throws(() => openManagedIntake(), /^Error: managed intake unavailable$/);
    assert.equal(invoked, 0);
    assert.deepEqual(readdirSync(dir), ["existing.sqlite"]);
    assert.equal(readFileSync(path, "utf8"), "fixture data");
    const after = statSync(path, { bigint: true });
    assert.equal(after.ino, before.ino);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeNs, before.mtimeNs);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
