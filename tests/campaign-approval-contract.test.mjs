import test from "node:test";
import assert from "node:assert/strict";
import { approvalIdentity, approvalWindowState, normalizeApprovalWindow, normalizeScheduledInstant } from "../server/campaign-approval-contract.mjs";

test("janela normaliza offsets, preserva finalidade e delimita início/fim", () => {
  const window = normalizeApprovalWindow({ purpose: "Curso eSocial", windowStart: "2026-11-10T10:00:00-03:00", windowEnd: "2026-11-10T14:00:00Z" });
  assert.equal(window.windowStart, "2026-11-10T13:00:00.000Z");
  assert.equal(approvalIdentity(window), approvalIdentity(normalizeApprovalWindow({ purpose: "Curso eSocial", windowStart: "2026-11-10T13:00:00Z", windowEnd: "2026-11-10T14:00:00+00:00" })));
  assert.notEqual(approvalIdentity(window), approvalIdentity({ ...window, purpose: "Curso eSocial " }));
  assert.equal(approvalWindowState(window, Date.parse(window.windowStart) - 1), "before");
  assert.equal(approvalWindowState(window, Date.parse(window.windowStart)), "active");
  assert.equal(approvalWindowState(window, Date.parse(window.windowEnd)), "expired");
});

test("janela e identidade recusam datas e valores inválidos", () => {
  const valid = { purpose: "Finalidade", windowStart: "2026-11-10T13:00:00Z", windowEnd: "2026-11-10T14:00:00Z" };
  for (const invalid of [
    { purpose: " " }, { windowStart: "2026-11-10T13:00:00" },
    { windowStart: "2026-02-30T13:00:00Z" }, { windowStart: "2026-11-10T13:00:00+24:00" },
    { windowEnd: valid.windowStart }, { windowEnd: "2026-11-10T12:00:00Z" },
  ]) assert.throws(() => normalizeApprovalWindow({ ...valid, ...invalid }));
  assert.throws(() => approvalWindowState(normalizeApprovalWindow(valid), NaN));
  assert.throws(() => approvalIdentity({ value: undefined }));
});

test("intenção de agenda preserva offset e obedece janela aprovada sem confiar em relógio inválido", () => {
  const windowStart = "2026-11-10T13:00:00Z", windowEnd = "2026-11-10T14:00:00Z";
  const now = Date.parse("2026-11-10T12:00:00Z");
  assert.deepEqual(normalizeScheduledInstant({ dueAt: "2026-11-10T10:00:00-03:00", windowStart, windowEnd, now }), {
    dueAt: "2026-11-10T13:00:00.000Z", offset: "-03:00",
  });
  assert.deepEqual(normalizeScheduledInstant({ dueAt: "2026-11-10T13:00:00Z", windowStart, windowEnd, now }), {
    dueAt: "2026-11-10T13:00:00.000Z", offset: "Z",
  });
  for (const dueAt of ["2026-11-10T12:59:59Z", "2026-11-10T14:00:00Z", "2026-11-10T13:00:00", "2026-02-30T13:00:00Z", "2026-11-10T13:00:00+24:00"]) {
    assert.throws(() => normalizeScheduledInstant({ dueAt, windowStart, windowEnd, now }));
  }
  for (const invalidNow of [NaN, Infinity, 1.5, undefined]) {
    assert.throws(() => normalizeScheduledInstant({ dueAt: windowStart, windowStart, windowEnd, now: invalidNow }));
  }
  assert.throws(() => normalizeScheduledInstant({ dueAt: windowStart, windowStart, windowEnd, now: Date.parse(windowStart) }));
  assert.throws(() => normalizeScheduledInstant({ dueAt: windowStart, windowStart: windowEnd, windowEnd: windowStart, now }));
});
