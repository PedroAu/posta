import { useState } from "react";
import { Pause, Play, Square } from "lucide-react";
import { api, number } from "./api";
import { Field } from "./components";
import type { Campaign, State } from "./types";

export default function QueueControls({
  campaign,
  state,
  action,
}: {
  campaign: Campaign;
  state: State;
  action: (fn: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  const [confirm, setConfirm] = useState<"resume" | "cancel" | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const count = (status: string) =>
    state.deliveryStats
      .filter((s) => s.campaign === campaign.id && s.status === status)
      .reduce((sum, s) => sum + s.count, 0);
  async function run(command: "pause" | "resume" | "cancel") {
    setBusy(true);
    setError("");
    try {
      await action(
        async () => {
          try {
            const result = await api(
              `/campaigns/${campaign.id}/${command}`,
              "POST",
              command === "pause" ? {} : { confirmName: name },
            );
            setConfirm(null);
            setName("");
            return result;
          } catch (e) {
            setError((e as Error).message);
            throw e;
          }
        },
        command === "pause"
          ? "Fila pausada."
          : command === "resume"
            ? "Pendentes retomados."
            : "Campanha cancelada; histórico preservado.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="queue-controls" aria-label="Controle da fila">
      <h3>Processamento da campanha</h3>
      <p>
        {number(count("queued"))} pendentes · {number(count("processing"))} em
        processamento · {number(count("accepted"))} aceitos pelo provedor ·{" "}
        {number(count("cancelled"))} cancelados · {number(count("failed"))}{" "}
        falhas para revisão · {number(count("suppressed"))} suprimidos
      </p>
      {campaign.pauseReason && (
        <div className="alert">{campaign.pauseReason}</div>
      )}
      <p className="muted">
        Pausar ou cancelar impede novas transmissões. Uma mensagem já em
        processamento pode concluir. Retomar continua os pendentes; falhas e
        resultados incertos precisam de revisão.
      </p>
      <div className="inline">
        {campaign.status === "queued" && (
          <button className="btn" disabled={busy} onClick={() => run("pause")}>
            <Pause size={16} />
            Pausar fila
          </button>
        )}
        {campaign.status === "paused" && (
          <button
            className="btn primary"
            disabled={busy}
            onClick={() => {
              setConfirm("resume");
              setName("");
              setError("");
            }}
          >
            <Play size={16} />
            Retomar pendentes
          </button>
        )}
        {["queued", "paused", "scheduled"].includes(campaign.status) && (
          <button
            className="btn danger"
            disabled={busy}
            onClick={() => {
              setConfirm("cancel");
              setName("");
              setError("");
            }}
          >
            <Square size={16} />
            Cancelar campanha
          </button>
        )}
      </div>
      {confirm && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            run(confirm);
          }}
        >
          <div className="alert">
            {confirm === "cancel"
              ? "O cancelamento é definitivo para esta campanha. Mensagens pendentes serão canceladas; o histórico e os envios já aceitos permanecem."
              : "Confira o provedor e as falhas antes de retomar. O público e o conteúdo dos jobs existentes permanecem os da criação da fila."}
          </div>
          <Field
            label="Confirme o nome da campanha"
            hint={`Digite: ${campaign.name}`}
          >
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoComplete="off"
              required
            />
          </Field>
          <div className="inline">
            <button
              className={`btn ${confirm === "cancel" ? "danger" : "primary"}`}
              disabled={busy || name !== campaign.name}
            >
              {busy
                ? "Processando…"
                : confirm === "cancel"
                  ? "Confirmar cancelamento"
                  : "Confirmar retomada"}
            </button>
            <button
              className="btn"
              type="button"
              disabled={busy}
              onClick={() => setConfirm(null)}
            >
              Voltar
            </button>
          </div>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
