import test from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { createContinuityEngineFixture as fixture } from "./helpers/spool-key-continuity-engine-fixture.mjs";
import {
  canonicalContinuityBytes as C,
  captureContinuitySnapshot,
  CONTINUITY_MAX_BYTES,
  continuityDigest as H,
} from "../server/intake/spool-key-continuity-contract.mjs";

// Instrument ONLY a disposable copy. No environment override or configurable
// production budget is added to the engine/codec under test.
function reduced(limit) {
  const directory = mkdtempSync(join(tmpdir(), "posta-continuity-capacity-"));
  try {
    cpSync(new URL("../server/", import.meta.url), join(directory, "server"), {
      recursive: true,
    });
    const contract = join(
      directory,
      "server/intake/spool-key-continuity-contract.mjs",
    );
    const source = readFileSync(contract, "utf8");
    assert.ok(
      source.includes("export const CONTINUITY_MAX_BYTES = 8 * 1024 * 1024;"),
    );
    writeFileSync(
      contract,
      source.replace(
        "export const CONTINUITY_MAX_BYTES = 8 * 1024 * 1024;",
        `export const CONTINUITY_MAX_BYTES = ${limit};`,
      ),
    );
    const script = `
      import {createContinuityEngineFixture as fixture,applyContinuityPlanFixture as apply} from ${JSON.stringify(new URL("./helpers/spool-key-continuity-engine-fixture.mjs", import.meta.url).href)};
      import * as normal from ${JSON.stringify(new URL("../server/intake/spool-key-continuity-engine.mjs", import.meta.url).href)};
      import * as limited from ${JSON.stringify(pathToFileURL(join(directory, "server/intake/spool-key-continuity-engine.mjs")).href)};
      import {canonicalContinuityBytes as C} from ${JSON.stringify(new URL("../server/intake/spool-key-continuity-contract.mjs", import.meta.url).href)};
      const f=fixture();let s=f.snapshot,previous=null;const rows=[];
      for(let i=1;i<=3;i++){
        const attempt=i===1?f.bootstrap(s,i):f.advance(s,i,previous);
        const reserve=normal.planReserve(s,attempt.intent,attempt.authorization), pending=apply(s,reserve);
        const reserveLimited=limited.planReserve(s,attempt.intent,attempt.authorization);
        const evidence=f.evidence(attempt.intent,attempt.source), request=f.confirmationRequest(pending,attempt.intent,evidence);
        const confirm=normal.planConfirm(pending,request,evidence),completed=apply(pending,confirm);
        const confirmLimited=limited.planConfirm(pending,request,evidence);
        const revoke=f.revoke(pending,50+i), revoking=limited.planRevoke(pending,revoke.intent,revoke.evidence);
        let latch=null;
        if(revoking.classification==='PLAN'){
          const latched=apply(pending,revoking);
          latch=limited.planConfirm(latched,f.confirmationRequest(latched,attempt.intent,evidence),evidence).classification;
        }
        rows.push({i,before:C(s).length,pending:C(pending).length,completed:C(completed).length,
          inputValid:limited.inspectContinuitySnapshot(s).ledgerReconstructed,
          pendingValid:limited.inspectContinuitySnapshot(pending).ledgerReconstructed,
          reserve:reserveLimited.classification,reservePlan:reserveLimited.plan!==null,
          confirm:confirmLimited.classification,confirmPlan:confirmLimited.plan!==null,
          revoke:revoking.classification,latch,gates:reserveLimited.gates,
          projectedValid:reserveLimited.classification==='PLAN'?limited.inspectContinuitySnapshot(apply(s,reserveLimited)).ledgerReconstructed:null});
        s=completed;if(i>1)previous=attempt;
      }
      console.log(JSON.stringify(rows));`;
    const run = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      {
        encoding: "utf8",
        timeout: 20000,
        env: { ...process.env, NODE_ENV: "test", POSTA_TEST_SLICE: "1" },
      },
    );
    assert.equal(run.error, undefined);
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("40k bound rejects a valid reserve whose full projection crosses the budget", () => {
  const rows = reduced(40000),
    row = rows[2];
  assert.equal(row.inputValid, true);
  assert.ok(row.before < 40000);
  assert.ok(row.pending > 40000);
  assert.equal(row.reserve, "BLOCKED");
  assert.equal(row.reservePlan, false);
  for (const entry of rows) {
    assert.deepEqual(Object.values(entry.gates), Array(8).fill(false));
    if (entry.reserve === "PLAN") {
      assert.equal(entry.projectedValid, true);
      assert.equal(entry.confirm, "PLAN");
    }
    if (entry.revoke === "PLAN") assert.equal(entry.latch, "PLAN");
  }
  assert.equal(rows[0].reserve, "PLAN");
  assert.ok(rows.some((row) => row.revoke === "PLAN"));
});

test("28k bound reserves room for RESULT before pending; an old pending still cannot emit an oversized confirm", () => {
  const rows = reduced(28000),
    row = rows[1];
  assert.equal(row.inputValid, true);
  assert.equal(row.pendingValid, true);
  assert.ok(row.pending < 28000);
  assert.ok(row.completed > 28000);
  assert.equal(row.reserve, "BLOCKED");
  assert.equal(row.reservePlan, false);
  assert.equal(row.confirm, "BLOCKED");
  assert.equal(row.confirmPlan, false);
  assert.equal(rows[0].reserve, "PLAN");
  assert.equal(rows[0].confirm, "PLAN");
  // Historical coherent states below the cap stay readable even when a new
  // reservation would need more conservative completion headroom.
  assert.equal(rows[0].pendingValid, true);
});

test("complete snapshot byte boundary accepts exactly 8 MiB and rejects one more byte", () => {
  const f = fixture(),
    snapshot = structuredClone(f.snapshot),
    a = H("anchor", snapshot.anchor);
  const record = (index) => {
    const hash = index.toString(16).padStart(64, "0");
    return {
      key: `MATERIAL#${hash}`,
      value: {
        protocol: "POSTA_SPOOL_KEY_CONTINUITY_MATERIAL_RECORD_V1",
        anchorSha256: a,
        attemptId: "00000000-0000-4000-8000-000000000001",
        intentDigest: "a".repeat(64),
        sourceOperationDigest: "b".repeat(64),
        material: {
          purpose: "payload",
          keyId: "key",
          epochId: "epoch",
          materialSha256: hash,
          materialCommitment: "c".repeat(64),
        },
      },
    };
  };
  const base = C(snapshot).length,
    size = C(record(0)).length;
  const count = Math.floor((CONTINUITY_MAX_BYTES - base + 1) / size);
  snapshot.records = Array.from({ length: count }, (_, index) => record(index));
  let remaining = CONTINUITY_MAX_BYTES - (base + count * size - 1);
  for (const row of snapshot.records) {
    const add = Math.min(remaining, 125);
    row.value.material.keyId += "x".repeat(add);
    remaining -= add;
    if (!remaining) break;
  }
  assert.equal(remaining, 0);
  assert.equal(C(snapshot).length, CONTINUITY_MAX_BYTES);
  // This vector validates the whole-snapshot codec boundary, not history:
  // material records deliberately have no corresponding intent/events.
  assert.equal(captureContinuitySnapshot(snapshot).records.length, count);
  const row = snapshot.records.find(
    (row) => row.value.material.keyId.length < 128,
  );
  row.value.material.keyId += "x";
  assert.equal(
    Buffer.byteLength(JSON.stringify(snapshot)) + 1,
    CONTINUITY_MAX_BYTES + 1,
  );
  assert.throws(() => captureContinuitySnapshot(snapshot));
});
