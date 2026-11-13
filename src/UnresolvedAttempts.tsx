import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';

type Attempt = { attemptId: string; operationId: string; jobId: string; campaignId: string | null; channel: string; state: 'prepared' | 'uncertain'; startedAt: string; jobStatus: string | null; operationState: string | null; feedback: { status: 'delivered' | 'bounced' | 'complained' | 'unrecognized'; createdAt: string | null } | null };
type Snapshot = { capturedAt: string; total: number; nextCursor: string | null; items: Attempt[] };

export default function UnresolvedAttempts() {
  const [pages, setPages] = useState<(string | null)[]>([null]);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const cursor = pages[pages.length - 1];
  const load = useCallback(async () => {
    const request = ++generation.current;
    try {
      const data = await api<Snapshot>(`/reconciliation/attempts${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (!Array.isArray(data.items) || !Number.isSafeInteger(data.total) || typeof data.capturedAt !== 'string' || !(data.nextCursor === null || typeof data.nextCursor === 'string')) throw new Error();
      if (request === generation.current) { setSnapshot(data); setError(''); }
    } catch { if (request === generation.current) { setSnapshot(null); setError('Não foi possível consultar as tentativas. A ausência de dados não libera a retomada.'); } }
  }, [cursor]);
  useEffect(() => { void load(); return () => { generation.current++; }; }, [load]);
  return <section aria-label="Tentativas pendentes de análise">
    <h4>Tentativas pendentes de análise</h4>
    <p>Esta consulta abrange todas as campanhas da conta. Uma tentativa preparada ou incerta exige análise; ela não confirma entrega nem autoriza reenvio ou saída de manutenção.</p>
    <button type="button" className="btn" onClick={() => void load()}>Atualizar tentativas</button>
    {error && <p role="alert">{error}</p>}
    {snapshot && <><p>Leitura: {new Date(snapshot.capturedAt).toLocaleString('pt-BR')}. {snapshot.total} tentativa(s); página {pages.length}. A lista pode mudar entre leituras.</p>
      <ul>{snapshot.items.map(item => <li key={item.attemptId}>Tentativa {item.attemptId} · item {item.jobId} · campanha {item.campaignId ?? 'indisponível'} · {item.state === 'prepared' ? 'preparada' : 'incerta'} · estado do item {item.jobStatus ?? 'indisponível'} · operação {item.operationState ?? 'indisponível'}{item.feedback && <> · feedback registrado no item: {{ delivered: 'entregue', bounced: 'devolvido', complained: 'reclamação', unrecognized: 'não reconhecido' }[item.feedback.status]}{item.feedback.createdAt ? ` em ${new Date(item.feedback.createdAt).toLocaleString('pt-BR')}` : ''} (não confirma esta tentativa)</>}.</li>)}</ul>
      <nav aria-label="Páginas de tentativas"><button type="button" className="btn" disabled={pages.length === 1} onClick={() => { setSnapshot(null); setPages(p => p.slice(0, -1)); }}>Tentativas anteriores</button><button type="button" className="btn" disabled={!snapshot.nextCursor} onClick={() => { if (snapshot.nextCursor) { setPages(p => [...p, snapshot.nextCursor]); setSnapshot(null); } }}>Próximas tentativas</button></nav>
    </>}
  </section>;
}
