import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, number } from "./api";
import { CheckList, Field } from "./components";
import type { ApprovalInspection } from "./types";

type AudiencePage = { group: string; offset: number; limit: number; total: number; items: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function inspection(value: unknown): ApprovalInspection {
  if (!isRecord(value) || !isRecord(value.window) || !isRecord(value.content) || !isRecord(value.counts) || !isRecord(value.footer) ||
      typeof value.id !== "string" || !value.id || typeof value.versionHash !== "string" || typeof value.audienceHash !== "string" ||
      typeof value.current !== "boolean" || !["before", "active", "expired"].includes(String(value.windowState)) ||
      !(value.invalidatedAt === null || typeof value.invalidatedAt === "string") ||
      !(value.invalidationReason === null || typeof value.invalidationReason === "string") ||
      ![value.window.purpose, value.window.windowStart, value.window.windowEnd].every((item) => typeof item === "string") ||
      ![value.content.name, value.content.subject, value.content.preheader, value.content.senderName, value.content.senderEmail, value.content.replyTo].every((item) => typeof item === "string") ||
      typeof value.footer.company !== "string" || typeof value.footer.address !== "string" ||
      !Array.isArray(value.content.blocks) || !value.content.blocks.every((item: unknown) => isRecord(item) && [item.id, item.type, item.content, item.url].every((field) => typeof field === "string")) ||
      ![value.counts.requested, value.counts.eligible, value.counts.excluded].every((item) => Number.isSafeInteger(item) && Number(item) >= 0) ||
      !Array.isArray(value.checks) || !value.checks.every((item: unknown) => isRecord(item) && typeof item.label === "string" && typeof item.ok === "boolean") ||
      !(value.approval === null || (isRecord(value.approval) && typeof value.approval.id === "string" && typeof value.approval.approved_at === "string" && (value.approval.invalidated_at === null || typeof value.approval.invalidated_at === "string")))) {
    throw new Error("A resposta da revisão está incompleta. Consulte novamente antes de aprovar.");
  }
  return value as ApprovalInspection;
}

// datetime-local intentionally has no timezone. Require the operator to supply
// the offset rather than silently using the browser or server timezone.
function explicitInstant(local: string, offset: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local) || !/^(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(offset)) {
    throw new Error("Informe data, horário e offset explícito, como -03:00 ou Z.");
  }
  return `${local}:00${offset}`;
}

function storageKey(campaignId: string) { return `posta:revision:${campaignId}`; }
function loadRevisionId(campaignId: string) {
  try { return sessionStorage.getItem(storageKey(campaignId)) || ""; } catch { return ""; }
}
function rememberRevision(campaignId: string, id: string) {
  try { sessionStorage.setItem(storageKey(campaignId), id); } catch { /* Optional convenience only. */ }
}

export default function ApprovalPanel({ campaignId, dirty, busy, save, work, onInspection }: {
  campaignId: string; dirty: boolean; busy: boolean;
  save: () => Promise<{ id: string }>;
  work: (fn: () => Promise<void>) => Promise<void>;
  onInspection: (revision: ApprovalInspection | null) => void;
}) {
  const [purpose, setPurpose] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [offset, setOffset] = useState("");
  const [revisionId, setRevisionId] = useState(() => campaignId ? loadRevisionId(campaignId) : "");
  const [revision, setRevision] = useState<ApprovalInspection | null>(null);
  const [audience, setAudience] = useState<AudiencePage | null>(null);
  const [restoreError, setRestoreError] = useState("");
  const [parametersChanged, setParametersChanged] = useState(false);
  const [windowUncertain, setWindowUncertain] = useState(false);
  const uncertainRef = useRef(false);
  const inspectionSequence = useRef(0);
  const mounted = useRef(true);
  const activeCampaign = useRef(campaignId);
  const inflight = useRef(false);
  if (activeCampaign.current !== campaignId) {
    const assignedDraftId = !activeCampaign.current && !!campaignId && inflight.current;
    activeCampaign.current = campaignId;
    if (!assignedDraftId) inspectionSequence.current++;
  }
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; inspectionSequence.current++; };
  }, []);
  const valid = (sequence: number, campaign: string) => mounted.current && sequence === inspectionSequence.current && activeCampaign.current === campaign;
  function run(fn: (sequence: number) => Promise<void>) {
    if (inflight.current) return;
    inflight.current = true;
    const sequence = ++inspectionSequence.current;
    void work(async () => { try { await fn(sequence); } finally { inflight.current = false; } });
  }

  function editingParameters() {
    inspectionSequence.current++;
    if (revision || inflight.current) { setParametersChanged(true); onInspection(null); }
  }

  useEffect(() => {
    if (dirty) { inspectionSequence.current++; setRevision(null); setAudience(null); onInspection(null); }
  }, [dirty, onInspection]);

  useEffect(() => {
    if (!campaignId || inflight.current) return;
    const saved = loadRevisionId(campaignId);
    setRevisionId(saved);
    setRevision(null);
    setAudience(null);
    setParametersChanged(false);
    onInspection(null);
    if (!saved || dirty) return;
    let current = true;
    const sequence = ++inspectionSequence.current;
    api<unknown>(`/campaigns/${encodeURIComponent(campaignId)}/revisions/${encodeURIComponent(saved)}`)
      .then((response) => { const value = inspection(response); if (current && sequence === inspectionSequence.current) { setRevision(value); onInspection(value); } })
      .catch(() => { if (current && sequence === inspectionSequence.current) setRestoreError("Não foi possível consultar a revisão salva. Confira o identificador ou crie uma nova."); });
    return () => { current = false; };
    // onInspection is a React state setter supplied by Composer.
  }, [campaignId, dirty, onInspection]);

  const watchedRevisionId = revision?.id;
  // The server owns the clock. Refresh at a bounded cadence and whenever the
  // operator returns; an unavailable check never implies an active window.
  useEffect(() => {
    if (!watchedRevisionId || !campaignId || dirty || parametersChanged || busy) return;
    const id = watchedRevisionId;
    const sequence = inspectionSequence.current;
    let stopped = false;
    let controller: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const refreshWindow = async () => {
      if (stopped || controller || document.visibilityState === "hidden") return;
      if (timer) clearTimeout(timer);
      controller = new AbortController();
      const thisController = controller;
      uncertainRef.current = true; setWindowUncertain(true); onInspection(null);
      deadline = setTimeout(() => thisController.abort(), 8000);
      try {
        const value = inspection(await api<unknown>(`/campaigns/${encodeURIComponent(campaignId)}/revisions/${encodeURIComponent(id)}`, "GET", undefined, thisController.signal));
        if (!stopped && mounted.current && sequence === inspectionSequence.current && activeCampaign.current === campaignId && value.id === id) {
          setRevision(value); uncertainRef.current = false; setWindowUncertain(false); onInspection(value);
        }
      } catch {
        // Keep the last snapshot visible but disable actions until revalidated.
      } finally {
        if (deadline) clearTimeout(deadline);
        controller = null;
        if (!stopped) timer = setTimeout(refreshWindow, 30000);
      }
    };
    const visibility = () => { if (document.visibilityState === "visible") void refreshWindow(); };
    window.addEventListener("focus", refreshWindow);
    document.addEventListener("visibilitychange", visibility);
    if (uncertainRef.current) void refreshWindow();
    else timer = setTimeout(refreshWindow, 30000);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (deadline) clearTimeout(deadline);
      controller?.abort();
      window.removeEventListener("focus", refreshWindow);
      document.removeEventListener("visibilitychange", visibility);
    };
  // Snapshot changes do not restart the periodic timer; identity and guards do.
  }, [watchedRevisionId, campaignId, dirty, parametersChanged, busy, onInspection]);

  async function inspect(id: string, campaign: string, sequence: number) {
    const value = inspection(await api<unknown>(`/campaigns/${encodeURIComponent(campaign)}/revisions/${encodeURIComponent(id)}`));
    if (!valid(sequence, campaign)) return null;
    setRevision(value); setRevisionId(value.id); setAudience(null); setRestoreError("");
    rememberRevision(campaign, value.id);
    onInspection(parametersChanged || dirty ? null : value);
    return value;
  }

  function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const request = { purpose, windowStart: start, windowEnd: end, offset };
    run(async (sequence) => {
      if (!request.purpose.trim()) throw new Error("Informe a finalidade da campanha.");
      const windowStart = explicitInstant(request.windowStart, request.offset.trim().toUpperCase());
      const windowEnd = explicitInstant(request.windowEnd, request.offset.trim().toUpperCase());
      setRevision(null); setAudience(null); onInspection(null);
      const originalCampaign = campaignId;
      const saved = await save();
      if (!mounted.current || sequence !== inspectionSequence.current || (activeCampaign.current !== originalCampaign && !(originalCampaign === "" && activeCampaign.current === saved.id))) return;
      // Saving a new draft may assign its first ID; this is the same operation.
      activeCampaign.current = saved.id;
      const created = await api<{ id: string }>(`/campaigns/${encodeURIComponent(saved.id)}/revisions`, "POST", { purpose: request.purpose, windowStart, windowEnd });
      if (!valid(sequence, saved.id)) return;
      const value = await inspect(created.id, saved.id, sequence);
      if (!value) return;
      if (value.id !== created.id || value.window.purpose !== request.purpose || Date.parse(value.window.windowStart) !== Date.parse(windowStart) || Date.parse(value.window.windowEnd) !== Date.parse(windowEnd)) {
        setRevision(null); onInspection(null);
        throw new Error("A revisão retornada não corresponde aos parâmetros informados. Crie outra revisão.");
      }
      setParametersChanged(false);
      uncertainRef.current = false; setWindowUncertain(false);
      onInspection(value);
    });
  }

  const invalidated = !!revision?.invalidatedAt || !!revision?.approval?.invalidated_at || revision?.current === false;
  const expired = revision?.windowState === "expired";
  const approved = !!revision?.approval && !invalidated;
  return (
    <section className="approval-panel" aria-labelledby="approval-title">
      <h3 id="approval-title">Revisão e aprovação da campanha</h3>
      <p>Crie uma revisão para conferir o conteúdo e o público congelados. Aprovar não envia nem agenda mensagens.</p>
      <form onSubmit={create}>
        <Field label="Finalidade da campanha"><textarea disabled={busy} value={purpose} onChange={(e) => { editingParameters(); setPurpose(e.target.value); }} required maxLength={1000} rows={2} /></Field>
        <p className="muted">Para envio real, informe o mesmo identificador usado no consentimento, por exemplo <strong>marketing</strong>. Ele deve conter até 128 letras sem acento, números, ponto, sublinhado, dois-pontos ou hífen. Finalidades descritivas existentes continuam visíveis, mas exigem nova revisão antes do envio.</p>
        <div className="field-grid">
          <Field label="Início da janela"><input disabled={busy} type="datetime-local" value={start} onChange={(e) => { editingParameters(); setStart(e.target.value); }} required /></Field>
          <Field label="Fim da janela"><input disabled={busy} type="datetime-local" value={end} onChange={(e) => { editingParameters(); setEnd(e.target.value); }} required /></Field>
        </div>
        <Field label="Offset da janela" hint="Informe o mesmo offset para os dois horários, por exemplo -03:00 ou Z para UTC."><input disabled={busy} value={offset} onChange={(e) => { editingParameters(); setOffset(e.target.value); }} placeholder="-03:00" required autoComplete="off" /></Field>
        <button className="btn" disabled={busy}>Criar revisão</button>
      </form>
      <div className="field-grid">
        <Field label="Identificador da revisão" hint="Use o identificador para consultar novamente uma revisão existente."><input disabled={busy} value={revisionId} onChange={(e) => { inspectionSequence.current++; setRevisionId(e.target.value); }} autoComplete="off" /></Field>
        <button type="button" className="btn" disabled={busy || !campaignId || !revisionId.trim()} onClick={() => run(async (sequence) => { await inspect(revisionId.trim(), campaignId, sequence); })}>Consultar revisão</button>
      </div>
      {restoreError && <p role="alert">{restoreError}</p>}
      {revision && <div aria-live="polite">
        <h4>Revisão registrada</h4>
        {windowUncertain && <p role="status">Não foi possível confirmar a janela ainda. A aprovação e o envio ficam bloqueados até nova consulta ao servidor.</p>}
        {dirty && <p role="status">Há alterações não salvas. Salve e crie uma nova revisão antes de aprovar ou enviar.</p>}
        {parametersChanged && <p role="status">Os campos de finalidade ou janela foram alterados. Crie uma nova revisão para usar esses valores.</p>}
        {invalidated && <p role="status">Revisão ou aprovação invalidada{revision.invalidationReason ? `: ${revision.invalidationReason}` : ""}. Crie outra revisão.</p>}
        {expired && <p role="status">A janela desta revisão expirou. Crie outra revisão.</p>}
        {!windowUncertain && !invalidated && !expired && <p role="status">{approved ? "Revisão aprovada" : "Revisão aguardando aprovação"}{revision.windowState === "before" ? " · janela ainda não iniciada" : ""}.</p>}
        <dl className="details">
          <dt>Campanha</dt><dd>{revision.content.name}</dd>
          <dt>Assunto</dt><dd>{revision.content.subject}</dd>
          <dt>Texto de prévia</dt><dd>{revision.content.preheader || "Não informado"}</dd>
          <dt>Remetente</dt><dd>{revision.content.senderName} &lt;{revision.content.senderEmail}&gt;</dd>
          <dt>Resposta</dt><dd>{revision.content.replyTo}</dd>
          <dt>Empresa no rodapé</dt><dd>{revision.footer.company}</dd>
          <dt>Endereço no rodapé</dt><dd>{revision.footer.address}</dd>
          <dt>Finalidade</dt><dd>{revision.window.purpose}</dd>
          <dt>Janela em UTC</dt><dd>{revision.window.windowStart} até {revision.window.windowEnd} (fim exclusivo)</dd>
          <dt>Público solicitado</dt><dd>{number(revision.counts.requested)}</dd>
          <dt>Elegível</dt><dd>{number(revision.counts.eligible)}</dd>
          <dt>Excluído</dt><dd>{number(revision.counts.excluded)}</dd>
          <dt>Versão</dt><dd><code>{revision.versionHash}</code></dd>
          <dt>Identidade do público</dt><dd><code>{revision.audienceHash}</code></dd>
          {revision.approval && <><dt>Aprovador (ID)</dt><dd>{revision.approval.actor}</dd><dt>Aprovada em</dt><dd>{revision.approval.approved_at}</dd></>}
        </dl>
        <h4>Conteúdo congelado</h4>
        <ol>{revision.content.blocks.map((block) => <li key={block.id}>{block.type}: {block.content}{block.url ? ` — ${block.url}` : ""}</li>)}</ol>
        <CheckList checks={revision.checks} />
        <div className="inline">
          {(["requested", "eligible", "excluded"] as const).map((group) => <button key={group} type="button" className="btn small" disabled={busy} onClick={() => run(async (sequence) => { const result = await api<AudiencePage>(`/campaigns/${encodeURIComponent(campaignId)}/revisions/${encodeURIComponent(revision.id)}/audience?group=${group}&offset=0&limit=20`); if (valid(sequence, campaignId)) setAudience(result); })}>{group === "requested" ? "Ver solicitados" : group === "eligible" ? "Ver elegíveis" : "Ver excluídos"}</button>)}
        </div>
        {audience && <div><p>{audience.total ? `Mostrando ${number(audience.offset + 1)}–${number(audience.offset + audience.items.length)} de ${number(audience.total)}.` : "Nenhum contato neste grupo."}</p><ul>{audience.items.map((item, index) => <li key={`${audience.offset + index}-${item}`}>{item}</li>)}</ul><div className="inline">{[Math.max(0, audience.offset - 20), audience.offset + 20].map((next, index) => <button key={index} type="button" className="btn small" disabled={busy || (index === 0 ? audience.offset === 0 : next >= audience.total)} onClick={() => run(async (sequence) => { const result = await api<AudiencePage>(`/campaigns/${encodeURIComponent(campaignId)}/revisions/${encodeURIComponent(revision.id)}/audience?group=${encodeURIComponent(audience.group)}&offset=${next}&limit=20`); if (valid(sequence, campaignId)) setAudience(result); })}>{index === 0 ? "Anteriores" : "Próximos"}</button>)}</div></div>}
        <button type="button" className="btn primary" disabled={busy || dirty || parametersChanged || windowUncertain || invalidated || expired || approved} onClick={() => run(async (sequence) => {
          const latest = await inspect(revision.id, campaignId, sequence);
          if (!latest || !valid(sequence, campaignId)) return;
          if (!latest.current || latest.invalidatedAt || latest.windowState === "expired" || latest.id !== revision.id || latest.versionHash !== revision.versionHash || latest.audienceHash !== revision.audienceHash || JSON.stringify(latest.window) !== JSON.stringify(revision.window)) throw new Error("Revisão alterada, inválida ou expirada; crie outra revisão.");
          await api(`/campaigns/${encodeURIComponent(campaignId)}/revisions/${encodeURIComponent(latest.id)}/approve`, "POST", {});
          if (valid(sequence, campaignId)) await inspect(latest.id, campaignId, sequence);
        })}>Aprovar revisão</button>
        {revision.approval?.invalidation_reason && <p>Motivo da invalidação da aprovação: {revision.approval.invalidation_reason}</p>}
      </div>}
    </section>
  );
}
