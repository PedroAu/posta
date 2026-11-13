import { createHash } from "node:crypto";

// This module defines only the identity/time contract. It does not authorize
// enqueueing or transmission and must be used inside the caller's transaction.
export const APPROVAL_CONTRACT_VERSION = 1;

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  throw new TypeError("Valor não suportado na identidade canônica");
}

function instant(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new TypeError("Data deve ter horário e offset explícito");
  }
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  const [, year, month, day, hour, minute, second, offset] = parts;
  const monthNumber = Number(month), dayNumber = Number(day);
  const lastDay = new Date(Date.UTC(Number(year), monthNumber, 0)).getUTCDate();
  if (Number(year) < 1000 || monthNumber < 1 || monthNumber > 12 || dayNumber < 1 || dayNumber > lastDay ||
      Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59 ||
      (offset !== "Z" && (Number(offset.slice(1, 3)) > 23 || Number(offset.slice(4)) > 59))) {
    throw new TypeError("Data ou offset inválido");
  }
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new TypeError("Data inválida");
  return new Date(timestamp).toISOString();
}

export function normalizeApprovalWindow({ purpose, windowStart, windowEnd }) {
  if (typeof purpose !== "string" || !purpose.trim() || purpose.length > 1000) {
    throw new TypeError("Finalidade deve ser informada");
  }
  const start = instant(windowStart), end = instant(windowEnd);
  if (start >= end) throw new TypeError("Janela deve ter início anterior ao fim");
  return { purpose, windowStart: start, windowEnd: end };
}

export function approvalIdentity(payload) {
  return createHash("sha256").update(canonical({
    ...payload,
    contractVersion: APPROVAL_CONTRACT_VERSION,
  })).digest("hex");
}

export function approvalWindowState(window, now) {
  if (!Number.isFinite(now)) throw new TypeError("Relógio inválido");
  const start = Date.parse(window.windowStart), end = Date.parse(window.windowEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) throw new TypeError("Janela inválida");
  if (now >= end) return "expired";
  if (now < start) return "before";
  return "active";
}

// Validates a proposed real-schedule instant against an already approved
// window. The caller must separately verify the approval, consent, provider
// and administrative gates, and persist the result atomically. This function
// does not authorize materializing jobs or calling a provider.
export function normalizeScheduledInstant({ dueAt, windowStart, windowEnd, now }) {
  if (!Number.isFinite(now) || !Number.isSafeInteger(now)) throw new TypeError("Relógio inválido");
  const normalizedDueAt = instant(dueAt);
  const start = instant(windowStart);
  const end = instant(windowEnd);
  if (start >= end) throw new TypeError("Janela inválida");
  if (Date.parse(normalizedDueAt) <= now) throw new TypeError("Agendamento deve estar no futuro");
  if (normalizedDueAt < start || normalizedDueAt >= end) throw new TypeError("Agendamento fora da janela aprovada");
  const offset = dueAt.endsWith("Z") ? "Z" : dueAt.slice(-6);
  return { dueAt: normalizedDueAt, offset };
}
