import { useState, type FormEvent } from "react";
import {
  Plus,
  ArrowRight,
  Workflow,
  Users,
  Clock,
  Mail,
  Play,
  Trash2,
  CheckCircle2,
} from "lucide-react";
import type { State, Automation } from "./types";
import { api } from "./api";
import { Empty, Modal, Field, Badge } from "./components";
export default function Automations({
  state,
  refresh,
  notify,
}: {
  state: State;
  refresh: () => Promise<State>;
  notify: (s: string) => void;
}) {
  const [creating, setCreating] = useState(false),
    [name, setName] = useState(""),
    [trigger, setTrigger] = useState("contact_added"),
    [tag, setTag] = useState(""),
    [steps, setSteps] = useState<Automation["steps"]>([
      { type: "wait", value: "1 dia" },
      { type: "email", value: "Email de boas-vindas" },
    ]),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [trace, setTrace] = useState<{ event: string; detail: string }[] | null>(
      null,
    );
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("/automations", "POST", { name, trigger, tag, steps });
      await refresh();
      setCreating(false);
      notify("Jornada salva como rascunho.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="page-head">
        <div>
          <span className="eyebrow">CONEXÕES QUE CONTINUAM</span>
          <h1>Automações</h1>
          <p>Desenhe o caminho. Prepare a próxima conversa.</p>
        </div>
        <button
          className="btn primary"
          onClick={() => {
            setCreating(true);
            setError("");
          }}
        >
          <Plus size={18} />
          Criar jornada
        </button>
      </div>
      <div className="automation-banner">
        <Workflow size={29} />
        <div>
          <strong>Da primeira impressão ao próximo passo.</strong>
          <p>
            Crie e simule jornadas. A execução automática de envios será
            conectada em uma próxima etapa.
          </p>
        </div>
        <span className="demo-label">Designer + simulação</span>
      </div>
      <div className="automation-grid">
        {state.automations.map((a) => (
          <section className="panel automation-card" key={a.id}>
            <div className="inline between">
              <span className="segment-icon">
                <Workflow size={23} />
              </span>
              <Badge status={a.status} />
            </div>
            <h2>{a.name}</h2>
            <p>
              {a.trigger === "contact_added"
                ? "Quando um contato é adicionado"
                : "Quando uma tag é adicionada"}
              {a.tag ? ` · ${a.tag}` : ""}
            </p>
            <Flow steps={a.steps} />
            <div className="automation-foot">
              <span>{a.runs} simulações</span>
              <button
                className="btn small"
                onClick={async () => {
                  try {
                    setTrace(
                      (await api(`/automations/${a.id}/simulate`, "POST", {}))
                        .trace,
                    );
                    await refresh();
                  } catch (e) {
                    notify((e as Error).message);
                  }
                }}
              >
                <Play size={15} />
                Simular
              </button>
              <button
                className="icon-btn"
                aria-label={`Excluir jornada ${a.name}`}
                onClick={async () => {
                  try {
                    await api(`/automations/${a.id}`, "DELETE");
                    await refresh();
                    notify("Jornada excluída.");
                  } catch (e) {
                    notify((e as Error).message);
                  }
                }}
              >
                <Trash2 size={16} />
              </button>
            </div>
          </section>
        ))}
      </div>
      {!state.automations.length && (
        <Empty
          title="Toda conexão tem uma jornada"
          description="Prepare uma sequência de boas-vindas para seus novos contatos."
        />
      )}
      {creating && (
        <Modal
          title="Criar uma jornada"
          onClose={() => setCreating(false)}
          wide
        >
          <form onSubmit={save}>
            <div className="field-grid">
              <Field label="Nome da jornada">
                <input
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Ex.: Boas-vindas à newsletter"
                />
              </Field>
              <Field label="Gatilho">
                <select
                  value={trigger}
                  onChange={(e) => setTrigger(e.target.value)}
                >
                  <option value="contact_added">Contato adicionado</option>
                  <option value="tag_added">Tag adicionada</option>
                </select>
              </Field>
            </div>
            <Field label="Tag do público">
              <input
                value={tag}
                onChange={(e) => setTag(e.target.value)}
                placeholder="Ex.: Novos contatos"
              />
            </Field>
            <div className="journey-builder">
              <div className="journey-trigger">
                <Users size={19} />
                {trigger === "contact_added"
                  ? "Contato adicionado"
                  : "Tag adicionada"}
              </div>
              {steps.map((s, i) => (
                <div className="journey-step" key={i}>
                  <span className="journey-line" />
                  <span className="journey-number">{i + 1}</span>
                  <select
                    aria-label={`Tipo da etapa ${i + 1}`}
                    value={s.type}
                    onChange={(e) =>
                      setSteps(
                        steps.map((x, j) =>
                          i === j
                            ? { ...x, type: e.target.value as "wait" | "email" }
                            : x,
                        ),
                      )
                    }
                  >
                    <option value="wait">Esperar</option>
                    <option value="email">Email planejado</option>
                  </select>
                  <input
                    aria-label={`Conteúdo da etapa ${i + 1}`}
                    value={s.value}
                    onChange={(e) =>
                      setSteps(
                        steps.map((x, j) =>
                          i === j ? { ...x, value: e.target.value } : x,
                        ),
                      )
                    }
                    required
                  />
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Remover etapa ${i + 1}`}
                    onClick={() => setSteps(steps.filter((_, j) => i !== j))}
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="btn small"
                onClick={() =>
                  setSteps([...steps, { type: "wait", value: "1 dia" }])
                }
              >
                <Plus size={16} />
                Adicionar etapa
              </button>
            </div>
            <div className="alert">
              A simulação registra as etapas sem esperar o tempo real e sem
              enviar emails.
            </div>
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <button className="btn primary" disabled={busy || !steps.length}>
              {busy ? "Salvando…" : "Salvar jornada"}
            </button>
          </form>
        </Modal>
      )}
      {trace && (
        <Modal title="Resultado da simulação" onClose={() => setTrace(null)}>
          <div className="trace">
            {trace.map((s, i) => (
              <div key={i}>
                <CheckCircle2 size={20} />
                <div>
                  <strong>{s.event}</strong>
                  <p>{s.detail}</p>
                </div>
              </div>
            ))}
          </div>
        </Modal>
      )}
    </>
  );
}
function Flow({ steps }: { steps: Automation["steps"] }) {
  return (
    <div className="flow-diagram">
      <span>
        <Users size={17} />
        <small>Gatilho</small>
      </span>
      {steps.slice(0, 3).map((s, i) => (
        <div key={i}>
          <ArrowRight size={14} />
          <span>
            {s.type === "wait" ? <Clock size={17} /> : <Mail size={17} />}
            <small>{s.type === "wait" ? s.value : "Email"}</small>
          </span>
        </div>
      ))}
    </div>
  );
}
