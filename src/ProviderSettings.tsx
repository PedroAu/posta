import { useState } from "react";
import { Send, CheckCircle2, AlertCircle, ExternalLink } from "lucide-react";
import { api } from "./api";
import { Badge } from "./components";
import type { State } from "./types";

export default function ProviderSettings({
  state,
  refresh,
  notify,
}: {
  state: State;
  refresh: () => Promise<State>;
  notify: (message: string) => void;
}) {
  const [checking, setChecking] = useState(false);
  const provider = state.provider,
    diagnostics = provider.diagnostics;
  return (
    <section className="panel settings-panel">
      <span className="metric-icon plum">
        <Send size={20} />
      </span>
      <h2>{provider.mode === "ses" ? "Amazon SES" : "Provedor SMTP"}</h2>
      <Badge status={provider.ready ? "configured" : "not_configured"} />
      <p>
        {provider.sender
          ? `Remetente: ${provider.sender}`
          : "Defina o remetente no servidor para conectar o provedor."}
        {provider.mode === "ses" && (
          <>
            <br />
            Região: {provider.region}
            <br />
            Domínio: {provider.identity || "A definir"}
          </>
        )}
      </p>
      {provider.mode === "ses" && (
        <>
          <button
            className="btn"
            disabled={checking || !provider.canCheck}
            onClick={async () => {
              setChecking(true);
              try {
                await api("/provider/check", "POST", {});
                await refresh();
                notify("Consulta concluída. Revise o estado do SES abaixo.");
              } catch (error) {
                notify((error as Error).message);
              } finally {
                setChecking(false);
              }
            }}
          >
            {checking ? "Consultando AWS…" : "Verificar conexão SES"}
          </button>
          {diagnostics?.checkedAt && (
            <p className="muted">
              Consultado em{" "}
              {new Date(diagnostics.checkedAt).toLocaleString("pt-BR")}. A
              consulta não envia emails.
            </p>
          )}
          {diagnostics?.error && (
            <p className="form-error" role="alert">
              {diagnostics.error}
            </p>
          )}
          {diagnostics?.account && (
            <dl className="ses-account">
              <div>
                <dt>Ambiente</dt>
                <dd>{diagnostics.account.sandbox ? "Sandbox" : "Produção"}</dd>
              </div>
              <div>
                <dt>Limite por 24 horas</dt>
                <dd>{diagnostics.account.max24HourSend}</dd>
              </div>
              <div>
                <dt>Cota restante</dt>
                <dd>{diagnostics.account.remaining}</dd>
              </div>
              <div>
                <dt>Limite por segundo</dt>
                <dd>{diagnostics.account.maxSendRate}</dd>
              </div>
            </dl>
          )}
          {!!diagnostics?.checks.length && (
            <ul className="ses-checks" aria-label="Prontidão do SES">
              {diagnostics.checks.map((check) => (
                <li key={check.label}>
                  {check.ok ? (
                    <CheckCircle2 size={17} aria-hidden="true" />
                  ) : (
                    <AlertCircle size={17} aria-hidden="true" />
                  )}
                  <span>
                    {check.label} — {check.ok ? "Concluído" : "Pendente"}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {!!diagnostics?.identity?.dns.length && (
            <details className="ses-dns">
              <summary>Registros DNS de autenticação</summary>
              {diagnostics.identity.dns.map((record) => (
                <div key={record.name}>
                  <strong>{record.type}</strong>
                  <p>
                    Nome: <code>{record.name}</code>
                  </p>
                  <p>
                    Valor: <code>{record.value}</code>
                  </p>
                </div>
              ))}
              <p>
                A verificação só é concluída após a publicação e propagação no
                DNS do domínio.
              </p>
            </details>
          )}
          <p>
            <a
              className="text-link"
              href={`https://${provider.region}.console.aws.amazon.com/ses/home?region=${provider.region}#/identities`}
              target="_blank"
              rel="noreferrer"
            >
              Abrir console SES <ExternalLink size={14} />
            </a>
          </p>
        </>
      )}
      <div className="alert">
        {provider.mode === "ses"
          ? "Campanhas reais exigem domínio autenticado, aprovação de produção, HTTPS e eventos de entrega conectados. Entre com a conta proprietária da Posta para consultar a AWS."
          : "O administrador configura as credenciais SMTP e autoriza o remetente no servidor."}
      </div>
      <p className="muted">
        Credenciais AWS permanecem no servidor. Nenhuma chave é solicitada ou
        armazenada no navegador.
      </p>
    </section>
  );
}
