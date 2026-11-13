import test from "node:test";
import assert from "node:assert/strict";
import { createSyntheticIntakeFacade } from "./helpers/synthetic-intake-facade.mjs";

test("private synthetic facade admits fixed domain operations and replay is idempotent", () => {
  const fixture = createSyntheticIntakeFacade();
  try {
    assert.deepEqual(Object.keys(fixture).sort(), ["close", "inspect", "persist", "replay"]);
    assert.equal(Object.isFrozen(fixture), true);
    assert.deepEqual(fixture.inspect(), { presentEnvelopesAuthenticated: true, clean: false });
    const first = fixture.persist(1, "known");
    assert.equal(first.status, "persisted");
    assert.deepEqual(fixture.persist(1, "known"), { status: "duplicate", id: first.id });
    assert.deepEqual(fixture.replay(first.id), { status: "applied" });
    assert.deepEqual(fixture.replay(first.id), { status: "already-applied" });
    assert.deepEqual(fixture.persist(1, "known"), { status: "duplicate", id: first.id });
    assert.deepEqual(fixture.inspect(), { presentEnvelopesAuthenticated: true, clean: false });
  } finally { fixture.close(); }
});

test("facades isolate installations and quarantine missing historical references", () => {
  const first = createSyntheticIntakeFacade();
  const second = createSyntheticIntakeFacade();
  try {
    const a = first.persist(1, "missing");
    const b = second.persist(1, "known");
    assert.notEqual(a.id, b.id);
    assert.throws(() => second.replay(a.id), /blocked/);
    assert.deepEqual(first.replay(a.id), { status: "quarantine" });
    assert.throws(() => first.persist(1, "missing"), /blocked/);
    assert.deepEqual(second.replay(b.id), { status: "applied" });
    assert.deepEqual(first.inspect(), { presentEnvelopesAuthenticated: true, clean: false });
  } finally { first.close(); second.close(); }
});

test("facade rejects injected paths, callbacks, extra arguments and use after close", () => {
  assert.throws(() => createSyntheticIntakeFacade("/tmp/example.sqlite"), /invalid fixture configuration/);
  const fixture = createSyntheticIntakeFacade();
  let invoked = false;
  const callback = () => { invoked = true; };
  try {
    for (const action of [() => fixture.persist(callback, "known"), () => fixture.persist(1, "known", callback), () => fixture.replay(callback), () => fixture.inspect(callback), () => fixture.close(callback), () => fixture.persist(0, "known"), () => fixture.persist(1, "real")]) assert.throws(action, /invalid/);
    assert.equal(invoked, false);
  } finally { fixture.close(); }
  fixture.close();
  assert.throws(() => fixture.persist(1, "known"), /closed/);
  assert.throws(() => fixture.replay("00000000-0000-0000-0000-000000000000"), /closed/);
  assert.throws(() => fixture.inspect(), /closed/);
});

test("conflicting synthetic payloads stay blocked and capacity failure is not a success", () => {
  const fixture = createSyntheticIntakeFacade();
  try {
    const original = fixture.persist(1, "known");
    assert.deepEqual(fixture.persist(1, "missing"), { status: "conflict" });
    assert.throws(() => fixture.persist(1, "known"), /blocked/);
    assert.throws(() => fixture.replay(original.id), /blocked/);
    for (let i = 2; i <= 16; i++) assert.equal(fixture.persist(i, "known").status, "persisted");
    assert.throws(() => fixture.persist(17, "known"), /blocked/);
    assert.throws(() => fixture.persist(18, "known"), /blocked/);
  } finally { fixture.close(); }
});
