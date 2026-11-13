import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "./api";
import { Field } from "./components";
import type { Contact, User } from "./types";

type Epoch = { epochId: string; purpose: string; current: boolean };
type ConsentResponse = { contactId: string; epochs: Epoch[] };

export default function ConsentManager({ contact, user }: { contact: Contact; user: User }) {
  const [epochs, setEpochs] = useState<Epoch[] | null>(null);
  const [purpose, setPurpose] = useState("");
  const [evidence, setEvidence] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const storageKey = `posta:consent-operation:v1:${user.tenant}:${user.id}:${contact.id}`;
  const blocked = useCallback(() => { try { return localStorage.getItem(storageKey) !== null; } catch { return true; } }, [storageKey]);
  const [uncertain, setUncertain] = useState(blocked);
  const generation = useRef(0);
  const submitting = useRef(false);
  const pendingRaw = useRef<string | null>(null);
  const reconcileRef = useRef<() => Promise<void>>(async () => {});
  reconcileRef.current = reconcile;
  const path = `/contacts/${encodeURIComponent(contact.id)}/consents`;
  const load = useCallback(async () => {
    const current = ++generation.current;
    setError("");
    try {
      const data = await api<ConsentResponse>(path);
      if (generation.current !== current) return;
      if (data.contactId !== contact.id || !Array.isArray(data.epochs) || data.epochs.some((e) => !e || typeof e.epochId !== "string" || typeof e.purpose !== "string" || typeof e.current !== "boolean")) throw new Error("Registro de consentimento indisponível.");
      setEpochs(data.epochs);
    } catch (e) {
      if (generation.current !== current) return;
      setEpochs(null);
      setError((e as Error).message || "Não foi possível consultar consentimentos.");
    }
  }, [contact.id, path]);
  useEffect(() => {
    void load();
    return () => { generation.current++; };
  }, [load]);
  useEffect(() => {
    const sync = () => {
      try {
        const raw = localStorage.getItem(storageKey);
        if (raw !== null) { pendingRaw.current = raw; setUncertain(true); }
        else if (pendingRaw.current) {
          // Another instance may have completed while this modal was open.
          // Absence from storage alone proves nothing: ask the server to
          // close or confirm the same operation before enabling the form.
          setUncertain(true); void reconcileRef.current();
        } else setUncertain(false);
      } catch { setUncertain(true); }
    };
    sync(); window.addEventListener("storage", sync); window.addEventListener("posta-consent-operation", sync);
    return () => { window.removeEventListener("storage", sync); window.removeEventListener("posta-consent-operation", sync); };
  }, [storageKey]);

  async function finishOperation(operationId: string, raw: string, data?: { purpose: string; evidence: string; consentConfirmed: true }) {
    const base = `/contacts/${encodeURIComponent(contact.id)}/consent-operations/${operationId}`;
    const result = await api<{operationId: string; state: string}>(data ? base : `${base}/close`, "POST", data);
    if (result.operationId !== operationId || !["closed", "completed", "rejected"].includes(result.state)) throw new Error("Resultado não terminal.");
    const current = localStorage.getItem(storageKey);
    if (current !== null && current !== raw) throw new Error("Outra operação exige reconciliação.");
    if (current === null && pendingRaw.current !== raw) throw new Error("Estado de reconciliação indisponível.");
    if (current === raw) localStorage.removeItem(storageKey);
    pendingRaw.current = null;
    setEpochs(null);
    setUncertain(false);
    window.dispatchEvent(new Event("posta-consent-operation"));
    setNotice(result.state === "completed" ? "Consentimento registrado. A evidência informada não é verificada automaticamente." : result.state === "rejected" ? "O servidor recusou a concessão. Consulte o contato antes de tentar novamente." : "Tentativa encerrada; não houve concessão por essa operação.");
    await load();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || blocked() || !epochs || !confirmed || !/^[A-Za-z0-9._:-]{1,128}$/.test(purpose) || !evidence.trim() || new TextEncoder().encode(evidence.trim()).length > 2048) return;
    submitting.current = true;
    // Ignore any earlier list response that is still in flight.
    generation.current++;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const operationId = crypto.randomUUID();
      const raw = JSON.stringify({version:1,tenant:user.tenant,actor:user.id,contact:contact.id,operationId});
      localStorage.setItem(storageKey, raw);
      if (localStorage.getItem(storageKey) !== raw) throw new Error("Estado de reconciliação indisponível.");
      pendingRaw.current = raw;
      setUncertain(true);
      window.dispatchEvent(new Event("posta-consent-operation"));
      await finishOperation(operationId, raw, { purpose, evidence, consentConfirmed: true });
      setPurpose("");
      setEvidence("");
      setConfirmed(false);
    } catch (e) {
      setUncertain(blocked());
      setError(`${(e as Error).message || "Não foi possível registrar."} O resultado pode ser desconhecido; reconcilie a operação antes de outra concessão.`);
      setEpochs(null);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  async function reconcile() {
    if (submitting.current) return;
    submitting.current = true; setBusy(true); setError(""); setNotice("");
    try {
      const raw = localStorage.getItem(storageKey) || pendingRaw.current;
      const pending: unknown = JSON.parse(raw || "null");
      if (!raw || !pending || typeof pending !== "object" || Array.isArray(pending)) throw new Error("Estado de reconciliação indisponível.");
      const p = pending as Record<string, unknown>;
      if (p.version !== 1 || p.tenant !== user.tenant || p.actor !== user.id || p.contact !== contact.id || typeof p.operationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(p.operationId)) throw new Error("Estado de reconciliação inválido.");
      await finishOperation(p.operationId,raw);
    } catch { setUncertain(true); setError("Não foi possível reconciliar. Novas concessões permanecem bloqueadas."); }
    finally { submitting.current = false; setBusy(false); }
  }

  const eligible = contact.status === "subscribed" && contact.consent;
  return (
    <section aria-labelledby="consent-heading">
      <h3 id="consent-heading">Consentimentos por finalidade</h3>
      <p className="muted">O sinal de consentimento no cadastro não cria automaticamente uma finalidade. Um registro ativo não comprova, por si só, que o contato esteja elegível para envio.</p>
      <button type="button" className="btn" disabled={busy} onClick={() => void load()}>Atualizar consentimentos</button>
      {error && <p className="form-error" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {uncertain && <div className="alert"><p>Uma tentativa pode estar em andamento ou ter sido registrada. Reconcilie antes de uma nova concessão.</p><button type="button" className="btn" disabled={busy} onClick={() => void reconcile()}>Reconciliar tentativa</button></div>}
      {epochs === null ? (!error && <p role="status">Consultando consentimentos…</p>) : epochs.length ? (
        <ul aria-label="Finalidades registradas">{epochs.map((epoch) => <li key={epoch.epochId}><strong>{epoch.purpose}</strong> — {epoch.current ? "Ativo no registro" : "Encerrado"}</li>)}</ul>
      ) : <p>Nenhuma finalidade registrada para este contato.</p>}
      {!eligible ? <p>Não é possível registrar uma concessão para este contato pelo estado atual. Esta ação não reativa inscrições ou remove supressões.</p> : (
        <form onSubmit={save}>
          <Field label="Identificador da finalidade" hint="Use o mesmo identificador da revisão da campanha: letras sem acento, números, ponto, hífen, dois-pontos ou sublinhado.">
            <input value={purpose} onChange={(e) => setPurpose(e.target.value)} pattern="[A-Za-z0-9._:-]{1,128}" maxLength={128} required disabled={busy || uncertain || !epochs} />
          </Field>
          <Field label="Referência da evidência" hint="Informe onde a autorização explícita pode ser verificada. Não inclua credenciais ou dados desnecessários.">
            <textarea value={evidence} onChange={(e) => setEvidence(e.target.value)} required maxLength={2048} disabled={busy || uncertain || !epochs} />
          </Field>
          {new TextEncoder().encode(evidence.trim()).length > 2048 && <p className="form-error" role="alert">A referência excede 2.048 bytes.</p>}
          <label className="checkbox-line"><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} required disabled={busy || uncertain || !epochs} />Confirmo que este contato autorizou expressamente esta finalidade e que a evidência informada corresponde à autorização.</label>
          <button className="btn primary" disabled={busy || uncertain || !epochs || !confirmed || new TextEncoder().encode(evidence.trim()).length > 2048}>{busy ? "Registrando…" : "Registrar consentimento"}</button>
        </form>
      )}
    </section>
  );
}
