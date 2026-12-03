import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api, number } from "./api";
import { Field } from "./components";
import type { ApprovalInspection } from "./types";

type ScheduleIntent = {
  id: string;
  revision: string;
  dueAt: string;
  offset: string;
  mode: "ses" | "smtp";
  status: "pending_safety_gate" | "awaiting_reconciliation" | "cancelled" | "materialized" | "audit_inconsistent";
  approvalState: "current" | "expired" | "invalidated" | "unavailable";
  campaignAttemptState: "recorded" | "none" | "unavailable";
  createdAt: string;
};

type OperationPayload = { action: "create"; revision: string; dueAt: string; mode: "ses" | "smtp" } | { action: "cancel"; intentId: string };
type PendingOperation = { version: 2; tenant: string; campaignId: string; operationId: string; payload: OperationPayload };

function parsePending(raw: string | null, tenant: string, campaignId: string): PendingOperation | null {
  try {
    const value: unknown = JSON.parse(raw || "null");
    if (!isRecord(value) || value.version !== 2 || value.tenant !== tenant || value.campaignId !== campaignId ||
      typeof value.operationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.operationId) || !isRecord(value.payload)) return null;
    const p = value.payload;
    if (p.action === "create" && Object.keys(p).sort().join(",") === "action,dueAt,mode,revision" && typeof p.revision === "string" && !!p.revision && typeof p.dueAt === "string" && !!p.dueAt && (p.mode === "ses" || p.mode === "smtp")) return value as PendingOperation;
    if (p.action === "cancel" && Object.keys(p).sort().join(",") === "action,intentId" && typeof p.intentId === "string" && !!p.intentId) return value as PendingOperation;
  } catch { /* Preserve unrecognized or legacy markers. */ }
  return null;
}

async function operationRequest(path: string, method: "GET" | "POST", body?: OperationPayload): Promise<unknown> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fetch(`/api${path}`, { method, signal: controller.signal, headers: { "X-Posta-Request": "1", ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined }).then(async (response) => {
        if (!response.ok) { const error = new Error("Operação indisponível.") as Error & { status?: number }; error.status = response.status; throw error; }
        return response.json();
      }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error("Resultado desconhecido.")); }, 8000); }),
    ]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseIntents(value: unknown): ScheduleIntent[] {
  if (!Array.isArray(value) || !value.every((item) => isRecord(item) &&
    [item.id, item.revision, item.dueAt, item.offset, item.createdAt].every((part) => typeof part === "string" && !!part) &&
    ["ses", "smtp"].includes(String(item.mode)) &&
    ["pending_safety_gate", "awaiting_reconciliation", "cancelled", "materialized", "audit_inconsistent"].includes(String(item.status)) &&
    ["current", "expired", "invalidated", "unavailable"].includes(String(item.approvalState)) &&
    ["recorded", "none", "unavailable"].includes(String(item.campaignAttemptState)))) {
    throw new Error("Não foi possível confirmar as intenções de agendamento. Consulte novamente.");
  }
  return value as ScheduleIntent[];
}

async function readIntents(campaignId: string, controller: AbortController): Promise<ScheduleIntent[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      api<unknown>(`/campaigns/${encodeURIComponent(campaignId)}/schedule-intents`, "GET", undefined, controller.signal).then(parseIntents),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error("Consulta interrompida."));
        controller.signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => { controller.abort(); }, 8000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) controller.signal.removeEventListener("abort", onAbort);
  }
}

function explicitInstant(local: string, offset: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local) || !/^(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(offset)) {
    throw new Error("Informe data, horário e offset explícito, como -03:00 ou Z.");
  }
  return `${local}:00${offset}`;
}

function previewUtc(local: string, offset: string): string | null {
  try {
    const instant = Date.parse(explicitInstant(local, offset.trim().toUpperCase()));
    return Number.isFinite(instant) ? new Date(instant).toISOString() : null;
  } catch { return null; }
}

const statusLabel: Record<ScheduleIntent["status"], string> = {
  pending_safety_gate: "Aguardando liberação de segurança",
  awaiting_reconciliation: "Tentativa interrompida ou bloqueada; exige análise antes de prosseguir",
  materialized: "Mensagens criadas na fila",
  cancelled: "Cancelada",
  audit_inconsistent: "Histórico inconsistente: reconciliação necessária",
};
const approvalLabel: Record<ScheduleIntent["approvalState"], string> = {
  current: "Aprovação vigente",
  expired: "Aprovação expirada",
  invalidated: "Aprovação invalidada",
  unavailable: "Aprovação não confirmada",
};

export default function ScheduleIntentPanel({ tenant, campaignId, approval, dirty, busy }: {
  tenant: string;
  campaignId: string;
  approval: ApprovalInspection | null;
  dirty: boolean;
  busy: boolean;
}) {
  const [due, setDue] = useState("");
  const [offset, setOffset] = useState("");
  const [mode, setMode] = useState<"ses" | "smtp">("ses");
  const [items, setItems] = useState<ScheduleIntent[] | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [working, setWorking] = useState(false);
  const [checking, setChecking] = useState(true);
  const [verified, setVerified] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const sequence = useRef(0);
  const scope = JSON.stringify([tenant, campaignId]);
  const active = useRef(scope);
  const inFlight = useRef(false);
  const confirmed = useRef(false);
  const mounted = useRef(false);
  const read = useRef<AbortController | null>(null);
  const storageKey = `posta.schedule.uncertain.v1:${encodeURIComponent(tenant)}:${encodeURIComponent(campaignId)}`;
  const blocked = useRef(true);
  const checkStorage = useCallback(() => {
    try { return localStorage.getItem(storageKey) !== null; } catch { return true; }
  }, [storageKey]);
  if (active.current !== scope) { active.current = scope; confirmed.current = false; sequence.current++; }

  const refresh = useCallback(async () => {
    if (!campaignId || inFlight.current || !mounted.current) return;
    read.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    const generation = ++sequence.current;
    const current = () => mounted.current && generation === sequence.current && active.current === scope;
    confirmed.current = false; setChecking(true); setVerified(false); setError(""); setNotice("");
    try {
      const result = await readIntents(campaignId, controller);
      if (current()) { confirmed.current = true; setItems(result); setVerified(true); }
    } catch {
      if (current()) setError("Não foi possível consultar as intenções de agendamento. Os dados exibidos podem estar desatualizados.");
    } finally {
      if (current()) setChecking(false);
    }
  }, [campaignId, scope]);

  useEffect(() => {
    mounted.current = true; confirmed.current = false;
    inFlight.current = false; setWorking(false);
    setItems(null); setVerified(false); setError(""); setNotice("");
    void refresh();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, 15000);
    const onFocus = () => { if (document.visibilityState === "visible") void refresh(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      mounted.current = false; confirmed.current = false; sequence.current++; read.current?.abort();
      window.clearInterval(timer); window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [refresh]);

  useEffect(() => {
    const sync = () => { blocked.current = checkStorage(); setUncertain(blocked.current); };
    sync(); window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [checkStorage]);

  const approvalKey = JSON.stringify(approval);
  useEffect(() => { if (approvalKey) void refresh(); }, [approvalKey, refresh]);

  async function resolveOperation(pending: PendingOperation, raw: string, reconcile: boolean) {
    const path = `/campaigns/${encodeURIComponent(campaignId)}/schedule-operations/${encodeURIComponent(pending.operationId)}`;
    const generation = ++sequence.current;
    const isCurrent = () => mounted.current && generation === sequence.current && active.current === scope;
    inFlight.current = true; setWorking(true); setError(""); setNotice("");
    read.current?.abort(); confirmed.current = false; setChecking(true); setVerified(false);
    try {
      let result: unknown;
      if (reconcile) {
        try { result = await operationRequest(path, "GET"); }
        catch (cause) {
          if (!(cause instanceof Error) || (cause as Error & { status?: number }).status !== 404) throw cause;
          result = await operationRequest(`${path}/close`, "POST", pending.payload);
        }
      } else result = await operationRequest(path, "POST", pending.payload);
      if (!isCurrent()) return;
      if (!isRecord(result) || result.operationId !== pending.operationId || !["completed", "rejected", "closed"].includes(String(result.state))) throw new Error("Resultado não terminal.");
      const readController = new AbortController(); read.current = readController;
      const list = await readIntents(campaignId, readController);
      if (!isCurrent()) return;
      const currentIntent = result.state === "completed" && isRecord(result.result) && typeof result.result.id === "string" ? list.find((item) => item.id === (result as { result: { id: string } }).result.id) : undefined;
      if (result.state === "completed" && !currentIntent) throw new Error("Resultado não reconciliado.");
      if (result.state === "completed" && pending.payload.action === "cancel" && (currentIntent?.id !== pending.payload.intentId || currentIntent.status !== "cancelled")) throw new Error("Cancelamento não reconciliado.");
      if (localStorage.getItem(storageKey) !== raw) throw new Error("Outra operação precisa de reconciliação.");
      localStorage.removeItem(storageKey);
      blocked.current = false; setUncertain(false); confirmed.current = true; setItems(list); setVerified(true);
      setNotice(result.state === "closed" ? "Tentativa encerrada com segurança; nenhuma alteração foi registrada por esta operação." : result.state === "rejected" ? "Operação recusada pelo servidor. Consulte os dados e tente novamente se necessário." : currentIntent?.status === "audit_inconsistent" ? "Operação concluída, mas o histórico atual está inconsistente. Consulte a intenção abaixo." : pending.payload.action === "create" && currentIntent?.status === "cancelled" ? "Criação concluída; na última consulta, esta intenção consta como cancelada." : pending.payload.action === "create" ? "Intenção registrada. Consulte o estado atual abaixo." : "Cancelamento concluído. Consulte o estado atual abaixo.");
    } catch {
      if (isCurrent()) setError("Resultado desconhecido: a operação pode ter sido registrada. Novas alterações permanecem bloqueadas até reconciliação segura.");
    } finally {
      if (isCurrent()) { inFlight.current = false; setWorking(false); setChecking(false); }
    }
  }

  async function perform(payload: OperationPayload) {
    if (!campaignId || inFlight.current || !confirmed.current || blocked.current || checkStorage()) return;
    const pending: PendingOperation = { version: 2, tenant, campaignId, operationId: crypto.randomUUID(), payload };
    const raw = JSON.stringify(pending);
    try { localStorage.setItem(storageKey, raw); if (localStorage.getItem(storageKey) !== raw) throw new Error("Estado indisponível."); }
    catch { blocked.current = true; setUncertain(true); setError("Não foi possível guardar o estado de segurança da operação."); return; }
    blocked.current = true; setUncertain(true);
    await resolveOperation(pending, raw, false);
  }

  function reconcile() {
    if (inFlight.current) return;
    try {
      const raw = localStorage.getItem(storageKey);
      const pending = parsePending(raw, tenant, campaignId);
      if (!raw || !pending) { setError("Registro de operação antigo ou inválido: não é possível reconciliar automaticamente. Mantenha o bloqueio e procure suporte."); return; }
      void resolveOperation(pending, raw, true);
    } catch { setError("Não foi possível acessar o registro de segurança. O bloqueio permanece ativo."); }
  }

  // Backend revalidates the approval and time on every write. The panel avoids
  // offering creation while a draft or approval is visibly stale.
  const canCreate = !!campaignId && !dirty && !!approval?.approval && approval.current === true &&
    approval.invalidatedAt === null && approval.approval.invalidated_at === null && approval.windowState !== "expired";
  const disabled = busy || working;
  const actionsDisabled = disabled || checking || !verified || uncertain || !!items?.some((item) => item.status === "audit_inconsistent");
  const attemptRecorded = !!items?.some((item) => item.campaignAttemptState === "recorded");
  const dueUtc = previewUtc(due, offset);
  return (
    <section className="approval-panel" aria-labelledby="schedule-intent-title">
      <h3 id="schedule-intent-title">Agendamento real</h3>
      <p>A intenção fica aguardando liberação de segurança. Ela não agenda a fila nem envia mensagens.</p>
      {verified && attemptRecorded && <p role="status">Existe uma tentativa anterior registrada para esta campanha. A criação de outra fila está bloqueada até reconciliação, mesmo que a intenção tenha sido cancelada. Verifique também o estado da fila existente.</p>}
      {verified && items?.some((item) => item.campaignAttemptState === "unavailable") && <p role="status">Não foi possível verificar o histórico de tentativas desta campanha.</p>}
      {!canCreate && <p role="status">Salve e aprove uma revisão vigente antes de registrar uma intenção.</p>}
      {canCreate && approval && <dl className="details">
        <dt>Revisão vinculada</dt><dd><code>{approval.id}</code></dd>
        <dt>Público elegível na revisão</dt><dd>{number(approval.counts.eligible)}</dd>
        <dt>Janela aprovada em UTC</dt><dd>{approval.window.windowStart} até {approval.window.windowEnd} (fim exclusivo)</dd>
      </dl>}
      <form onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (!canCreate || !approval || actionsDisabled) return;
        let dueAt: string;
        try { dueAt = explicitInstant(due, offset.trim().toUpperCase()); }
        catch (cause) { setError(cause instanceof Error ? cause.message : "Data inválida."); return; }
        void perform({ action: "create", revision: approval.id, dueAt, mode });
      }}>
        <div className="field-grid">
          <Field label="Data e horário do envio pretendido"><input type="datetime-local" value={due} onChange={(event) => setDue(event.target.value)} required disabled={actionsDisabled || !canCreate} /></Field>
          <Field label="Offset do envio pretendido" hint="Informe, por exemplo, -03:00 ou Z para UTC."><input value={offset} onChange={(event) => setOffset(event.target.value)} placeholder="-03:00" required disabled={actionsDisabled || !canCreate} autoComplete="off" /></Field>
        </div>
        {dueUtc && <p role="status">Horário pretendido em UTC: {dueUtc}. Prévia local; o servidor valida a janela e os gates ao registrar a intenção.</p>}
        <Field label="Provedor pretendido"><select value={mode} onChange={(event) => setMode(event.target.value as "ses" | "smtp")} disabled={actionsDisabled || !canCreate}><option value="ses">Amazon SES</option><option value="smtp">SMTP</option></select></Field>
        <button className="btn" type="submit" disabled={actionsDisabled || !canCreate}>Registrar intenção de agendamento</button>
      </form>
      <div className="inline"><h4>Intenções registradas</h4><button type="button" className="btn small" disabled={disabled || !campaignId} onClick={() => void refresh()}>Atualizar intenções</button></div>
      {error && <p role="alert">{error}</p>}
      {uncertain && <p role="status">Resultado da operação ainda não confirmado. Novas alterações estão bloqueadas; consultar o histórico não comprova que uma requisição pendente deixou de executar.</p>}
      {uncertain && <button type="button" className="btn small" disabled={disabled} onClick={reconcile}>Reconciliar operação</button>}
      {notice && <p role="status">{notice}</p>}
      {checking && <p role="status">Verificando estado das intenções e aprovações…</p>}
      {!checking && !verified && items !== null && <p>Última consulta disponível; estado atual não confirmado.</p>}
      {items === null ? <p className="muted">{error ? "A lista não está disponível." : "Consultando intenções…"}</p> : items.length === 0 ? <p className="muted">Nenhuma intenção registrada.</p> : <ul>{items.map((item) => <li key={item.id}>
        <p><strong>{statusLabel[item.status]}</strong> · {checking ? "Verificando aprovação…" : !verified ? "Aprovação não confirmada" : approvalLabel[item.approvalState]}</p>
        <p>Horário em UTC: {item.dueAt} · Offset informado: {item.offset} · Provedor: {item.mode === "ses" ? "Amazon SES" : "SMTP"}</p>
        <p>Revisão: <code>{item.revision}</code></p>
        {(["pending_safety_gate", "awaiting_reconciliation"].includes(item.status)) && <button type="button" className="btn small" disabled={actionsDisabled} onClick={() => void perform({ action: "cancel", intentId: item.id })}>Cancelar intenção</button>}
      </li>)}</ul>}
    </section>
  );
}
