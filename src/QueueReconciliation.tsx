import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from './api';
import { Field } from './components';
import type { User } from './types';
import UnresolvedAttempts from './UnresolvedAttempts';

type Evidence = 'provider_reviewed' | 'provider_unavailable';
type Reason = 'no_further_action' | 'unable_to_confirm';
type Decision = { type: string; actorId: string; evidence: Evidence; reason: Reason; createdAt: string };
type Item = { jobId: string; campaignId: string; provider: string; createdAt: string; providerId: string | null; unresolvedAttempt: boolean | null; feedback: { status: string; createdAt: string } | null; decision: Decision | null };
type Snapshot = { capturedAt: string; total: number; truncated: boolean; nextCursor: string | null; items: Item[] };
type Pending = { version: 1; tenant: string; actor: string; campaign: string; job: string; evidence: Evidence; reason: Reason };

function pendingFrom(raw: string | null, tenant: string, actor: string, campaign: string): Pending | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw);
    if (p.version !== 1 || p.tenant !== tenant || p.actor !== actor || p.campaign !== campaign || typeof p.job !== 'string' || !p.job || !['provider_reviewed','provider_unavailable'].includes(p.evidence) || !['no_further_action','unable_to_confirm'].includes(p.reason)) return null;
    return p as Pending;
  } catch { return null; }
}

export default function QueueReconciliation({ campaignId, user }: { campaignId: string; user: User }) {
  const key = `posta:queue-reconciliation:v1:${user.tenant}:${user.id}:${campaignId}`;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [selected, setSelected] = useState('');
  const [evidence, setEvidence] = useState<Evidence | ''>('');
  const [reason, setReason] = useState<Reason | ''>('');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [storageError, setStorageError] = useState(false);
  const [pages, setPages] = useState<(string | null)[]>([null]);
  const pageCursor = pages[pages.length - 1];
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const loadGeneration = useRef(0);
  const pendingRef = useRef<Pending | null>(null);
  const loadingMissing = useRef(false);
  const loadRef = useRef<() => Promise<Snapshot | null>>(async () => null);
  const sync = useCallback(() => {
    try {
      const raw = localStorage.getItem(key); const value = pendingFrom(raw, user.tenant, user.id, campaignId);
      setStorageError(raw !== null && value === null);
      if (value) { pendingRef.current = value; setPending(value); return; }
      if (raw !== null) return;
      const previous = pendingRef.current;
      if (!previous) { setPending(null); return; }
      // Another tab or an unmounted component removed the local marker. Keep
      // the form locked until the server confirms a terminal decision.
      setPending(previous);
      if (loadingMissing.current) return;
      loadingMissing.current = true;
      void (async () => {
        try {
          const result = await api<Snapshot>(`/reconciliation?campaign=${encodeURIComponent(campaignId)}&job=${encodeURIComponent(previous.job)}`);
          if (!mounted.current || localStorage.getItem(key) !== null || pendingRef.current !== previous) return;
          if (result?.items.some(i => i.jobId === previous.job && i.campaignId === campaignId && i.unresolvedAttempt === false && i.decision?.type === 'closed_without_retry' && i.decision.actorId === user.id && i.decision.evidence === previous.evidence && i.decision.reason === previous.reason)) {
            const updated = await loadRef.current();
            if (!updated || !mounted.current || localStorage.getItem(key) !== null || pendingRef.current !== previous) return;
            pendingRef.current = null; setPending(null); setSelected(''); setConfirm(false); setNotice('A decisão já consta no histórico.');
          }
        } catch { if (mounted.current) setStorageError(true); }
        finally { loadingMissing.current = false; }
      })();
    } catch { setStorageError(true); }
  }, [key, user.tenant, user.id, campaignId]);
  const load = useCallback(async () => {
    const generation = ++loadGeneration.current;
    try {
      const data = await api<Snapshot>(`/reconciliation?campaign=${encodeURIComponent(campaignId)}${pageCursor ? `&cursor=${encodeURIComponent(pageCursor)}` : ''}`);
      if (!Array.isArray(data.items) || typeof data.capturedAt !== 'string' || typeof data.truncated !== 'boolean' || !(data.nextCursor === null || typeof data.nextCursor === 'string') || data.truncated !== !!data.nextCursor) throw new Error('Resposta inválida.');
      if (!mounted.current || generation !== loadGeneration.current) return null;
      setSnapshot(data); setError('');
      return data;
    } catch (e) { if (mounted.current && generation === loadGeneration.current) { setSnapshot(null); setError((e as Error).message || 'Não foi possível consultar a fila.'); } return null; }
  }, [campaignId, pageCursor]);
  loadRef.current = load;
  useEffect(() => {
    mounted.current = true; sync(); void load();
    const onStorage = () => sync(); window.addEventListener('storage', onStorage); window.addEventListener('posta-reconciliation', onStorage);
    return () => { mounted.current = false; loadGeneration.current++; window.removeEventListener('storage', onStorage); window.removeEventListener('posta-reconciliation', onStorage); };
  }, [sync, load]);
  const signal = () => window.dispatchEvent(new Event('posta-reconciliation'));
  async function execute(p: Pending, raw: string) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(''); setNotice('');
    try {
      const result = await api<Decision & { jobId: string }>(`/reconciliation/${encodeURIComponent(p.job)}/close`, 'POST', { evidence: p.evidence, reason: p.reason });
      if (result.jobId !== p.job || result.type !== 'closed_without_retry' || result.evidence !== p.evidence || result.reason !== p.reason) throw new Error('Resposta de decisão inconsistente.');
      if (localStorage.getItem(key) !== raw) throw new Error('Outra tentativa requer verificação.');
      localStorage.removeItem(key);
      if (mounted.current) { pendingRef.current = null; setSnapshot(null); setPending(null); setSelected(''); setEvidence(''); setReason(''); setConfirm(false); setNotice('Item encerrado sem nova tentativa.'); }
      signal();
      if (mounted.current) await load();
    } catch {
      if (mounted.current) { sync(); setError('Não foi possível confirmar o resultado. Repita a mesma decisão ou atualize a situação antes de qualquer outra decisão.'); }
    } finally { busyRef.current = false; if (mounted.current) setBusy(false); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busyRef.current || pending || storageError || !selected || !evidence || !reason || !confirm || !snapshot?.items.some(i => i.jobId === selected && i.campaignId === campaignId && !i.decision && i.unresolvedAttempt === false)) return;
    const p: Pending = { version: 1, tenant: user.tenant, actor: user.id, campaign: campaignId, job: selected, evidence, reason };
    const raw = JSON.stringify(p);
    try {
      if (localStorage.getItem(key) !== null) { sync(); return; }
      localStorage.setItem(key, raw);
      if (localStorage.getItem(key) !== raw) throw new Error();
      pendingRef.current = p; setPending(p); signal(); await execute(p, raw);
    } catch { setStorageError(true); setError('Não foi possível preservar o estado da decisão.'); }
  }
  async function refresh() {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true);
    try {
      const refreshed = await load();
      if (!refreshed) return;
      const raw = localStorage.getItem(key); const p = pendingFrom(raw, user.tenant, user.id, campaignId) || (raw === null ? pendingRef.current : null);
      const current = p ? await api<Snapshot>(`/reconciliation?campaign=${encodeURIComponent(campaignId)}&job=${encodeURIComponent(p.job)}`) : null;
      // Only a persisted terminal decision proves that a delayed request can no
      // longer change this job. An empty or truncated list proves nothing.
      if (p && current?.items.some(i => i.jobId === p.job && i.campaignId === campaignId && i.unresolvedAttempt === false && i.decision?.type === 'closed_without_retry' && i.decision.actorId === user.id && i.decision.evidence === p.evidence && i.decision.reason === p.reason) && localStorage.getItem(key) === raw) {
        if (raw !== null) localStorage.removeItem(key);
        pendingRef.current = null; setPending(null); setSelected(''); setConfirm(false); setNotice('A decisão já consta no histórico.'); signal();
      } else sync();
    } catch { setStorageError(true); }
    finally { busyRef.current = false; if (mounted.current) setBusy(false); }
  }
  const items = snapshot?.items.filter(i => i.campaignId === campaignId) || [];
  return <section aria-label="Reconciliação da fila">
    <h3>Resultados para revisão</h3>
    <UnresolvedAttempts />
    <p className="muted">Revise o resultado no provedor. Encerrar registra a decisão e não envia novamente a mensagem. Tentativas preparadas ou incertas impedem o encerramento do item e exigem reconciliação.</p>
    {snapshot && <p>Leitura: {new Date(snapshot.capturedAt).toLocaleString('pt-BR')}. Página {pages.length}; {snapshot.total} itens nesta campanha. A lista pode mudar entre leituras.</p>}
    <button type="button" className="btn" onClick={() => void refresh()} disabled={busy}>Atualizar situação</button>
    {error && <p role="alert">{error}</p>}{storageError && <p role="alert">Estado local de reconciliação indisponível. Não é possível iniciar outra decisão.</p>}{notice && <p role="status">{notice}</p>}
    {!snapshot && !error && <p role="status">Consultando resultados…</p>}
    {snapshot && items.length === 0 && <p>{pages.length > 1 ? 'Nenhum item nesta página; a lista pode ter mudado. Volte à página anterior para atualizar.' : 'Nenhum resultado para revisão nesta campanha.'}</p>}
    {pending && <div className="alert"><p>Há uma decisão com resultado ainda não confirmado para o item {pending.job}. Não escolha outra decisão até reconciliar.</p><button type="button" className="btn" disabled={busy || storageError} onClick={() => { try { const raw = localStorage.getItem(key); const current = pendingFrom(raw,user.tenant,user.id,campaignId); if (raw && current && JSON.stringify(current) === JSON.stringify(pending)) void execute(current,raw); else sync(); } catch { setStorageError(true); } }}>Repetir mesma decisão</button></div>}
    {items.length > 0 && <ul aria-label="Itens de reconciliação">{items.map(item => <li key={item.jobId}>
      <p>Item {item.jobId} · {item.provider} · criado em {new Date(item.createdAt).toLocaleString('pt-BR')}.</p>
      <p>{item.feedback ? `Feedback registrado: ${item.feedback.status}.` : 'Sem feedback registrado; isso não comprova entrega.'} {item.providerId ? `Referência do provedor: ${item.providerId}.` : 'Referência do provedor indisponível.'}</p>
      {item.decision && item.unresolvedAttempt === false ? <p>Encerrado sem nova tentativa em {new Date(item.decision.createdAt).toLocaleString('pt-BR')}.</p> : item.decision ? <p>Existe uma decisão anterior, mas {item.unresolvedAttempt ? 'há tentativa pendente que exige reconciliação.' : 'não foi possível verificar as tentativas.'}</p> : <><button type="button" className="btn" disabled={busy || !!pending || storageError || item.unresolvedAttempt !== false} onClick={() => { setSelected(item.jobId); setEvidence(''); setReason(''); setConfirm(false); setNotice(''); }}>Revisar item {item.jobId}</button>{item.unresolvedAttempt !== false && <p>{item.unresolvedAttempt ? 'Tentativa pendente: o encerramento exige reconciliação.' : 'Não foi possível verificar tentativas; encerramento indisponível.'}</p>}</>}
    </li>)}</ul>}
    {snapshot && <nav aria-label="Páginas da reconciliação">
      <button type="button" className="btn" disabled={busy || !!pending || pages.length === 1} onClick={() => { setSelected(''); setSnapshot(null); setPages(current => current.slice(0, -1)); }}>Página anterior</button>
      <button type="button" className="btn" disabled={busy || !!pending || !snapshot.nextCursor} onClick={() => { const next = snapshot.nextCursor; if (!next) return; setSelected(''); setSnapshot(null); setPages(current => [...current, next]); }}>Próxima página</button>
    </nav>}
    {selected && !pending && <form onSubmit={submit}>
      <p>Decisão para o item {selected}</p>
      <Field label="Evidência consultada"><select value={evidence} onChange={e => setEvidence(e.target.value as Evidence | '')} required><option value="">Selecione</option><option value="provider_reviewed">Consultei o provedor</option><option value="provider_unavailable">Provedor indisponível</option></select></Field>
      <Field label="Motivo do encerramento"><select value={reason} onChange={e => setReason(e.target.value as Reason | '')} required><option value="">Selecione</option><option value="no_further_action">Nenhuma outra ação necessária</option><option value="unable_to_confirm">Não foi possível confirmar o resultado</option></select></Field>
      <label><input type="checkbox" checked={confirm} onChange={e => setConfirm(e.target.checked)} /> Confirmo o encerramento sem nova tentativa de envio.</label>
      <div className="inline"><button className="btn primary" disabled={busy || !evidence || !reason || !confirm || storageError}>Confirmar encerramento</button><button type="button" className="btn" disabled={busy} onClick={() => setSelected('')}>Voltar</button></div>
    </form>}
  </section>;
}
