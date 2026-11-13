import { useEffect, useState } from 'react';
import { api, number } from './api';

type Totals = { total: number; queued: number; processing: number; accepted: number; suppressed: number; cancelled: number; failedOrUncertain: number; simulated: number; other: number; feedback: { delivered: number; bounced: number; complained: number; other: number } };
type Report = { campaignId: string; capturedAt: string; actual: Totals; simulation: Totals; unclassified: Totals };

export default function CampaignReport({ campaignId }: { campaignId: string }) {
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setReport(null); setError('');
    api<Report>(`/campaigns/${encodeURIComponent(campaignId)}/report`, 'GET', undefined, controller.signal)
      .then(result => { if (!controller.signal.aborted) setReport(result); })
      .catch(() => { if (!controller.signal.aborted) setError('Não foi possível carregar o relatório.'); });
    return () => controller.abort();
  }, [campaignId]);
  return <section aria-label="Relatório da campanha">
    <h3>Relatório da campanha</h3>
    {error && <p role="alert">{error}</p>}
    {!error && !report && <p role="status">Carregando relatório…</p>}
    {report && <>
      <p>Operação real: {number(report.actual.total)} registros · {number(report.actual.accepted)} aceitos · {number(report.actual.feedback.delivered)} com entrega informada · {number(report.actual.failedOrUncertain)} falhas ou resultados incertos.</p>
      <p>Simulações e testes: {number(report.simulation.total)} registros. Pendentes reais: {number(report.actual.queued)} · em processamento: {number(report.actual.processing)} · cancelados: {number(report.actual.cancelled)} · suprimidos: {number(report.actual.suppressed)}.</p>
      <p className="muted">O feedback reflete o estado de maior gravidade registrado por mensagem; sua cobertura ainda não foi comprovada. Aceitação não significa entrega. Cliques e conversões indisponíveis. Leitura em {new Date(report.capturedAt).toLocaleString('pt-BR')}.</p>
      {report.unclassified.total > 0 && <p role="alert">{number(report.unclassified.total)} registros têm tipo não classificado e não foram incluídos na operação real.</p>}
    </>}
  </section>;
}
