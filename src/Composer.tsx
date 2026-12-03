import { useState, type FormEvent } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Save,
  Eye,
  Plus,
  Type,
  AlignLeft,
  Image,
  MousePointer2,
  Minus,
  Trash2,
  ArrowUp,
  ArrowDown,
  GripVertical,
  Monitor,
  Smartphone,
  Calendar,
  Send,
  FileText,
  FlaskConical,
  X,
} from "lucide-react";
import type { State, Campaign, Block, Review, ApprovalInspection } from "./types";
import { api, number } from "./api";
import { Field, Modal, EmailView, CheckList } from "./components";
import ApprovalPanel from "./ApprovalPanel";
import ScheduleIntentPanel from "./ScheduleIntentPanel";

const blockTypes = [
  { type: "heading", label: "Título", icon: Type },
  { type: "text", label: "Texto", icon: AlignLeft },
  { type: "image", label: "Imagem", icon: Image },
  { type: "button", label: "Botão", icon: MousePointer2 },
  { type: "divider", label: "Divisor", icon: Minus },
] as const;
export default function Composer({
  state,
  initial,
  refresh,
  notify,
  onBack,
}: {
  state: State;
  initial: Campaign;
  refresh: () => Promise<State>;
  notify: (s: string) => void;
  onBack: () => void;
}) {
  const [campaign, setCampaign] = useState(initial),
    [step, setStep] = useState(0),
    [selected, setSelected] = useState<string | undefined>(
      initial.blocks[0]?.id,
    ),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [dirty, setDirty] = useState(!initial.id),
    [mobile, setMobile] = useState(false),
    [review, setReview] = useState<Review | null>(null),
    [approval, setApproval] = useState<ApprovalInspection | null>(null),
    [preview, setPreview] = useState(""),
    [modal, setModal] = useState<
      "template" | "schedule" | "send" | "send-test" | "leave" | null
    >(null),
    [confirmName, setConfirmName] = useState(""),
    [dragged, setDragged] = useState("");
  const active = campaign.blocks.find((b) => b.id === selected);
  const fixedAudience = campaign.audienceMode === "fixed";
  const fixedEmails = new Set(
    (campaign.audienceEmails || []).map((email) => email.toLowerCase()),
  );
  const eligibleCount = state.contacts.filter(
    (contact) =>
      contact.status === "subscribed" &&
      contact.consent &&
      (fixedAudience
        ? fixedEmails.has(contact.email.toLowerCase())
        : !campaign.segment || contact.tag === campaign.segment),
  ).length;
  function change(value: Partial<Campaign>) {
    setCampaign((c) => ({ ...c, ...value }));
    setDirty(true);
    setReview(null);
    setApproval(null);
  }
  function patchBlock(value: Partial<Block>) {
    change({
      blocks: campaign.blocks.map((b) =>
        b.id === selected ? { ...b, ...value } : b,
      ),
    });
  }
  async function save() {
    // Do not write an unchanged draft: a write can invalidate an approved
    // revision, and a review must continue to refer to the same snapshot.
    if (campaign.id && !dirty) return campaign;
    const c = await api<Campaign>(
      campaign.id ? `/campaigns/${campaign.id}` : "/campaigns",
      campaign.id ? "PUT" : "POST",
      campaign,
    );
    setCampaign(c);
    setDirty(false);
    await refresh();
    return c;
  }
  async function work(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function goStep(next: number) {
    if (next === 2) {
      await work(async () => {
        const c = await save();
        setReview(await api(`/campaigns/${c.id}/review`));
        await refresh();
        setStep(2);
      });
    } else setStep(next);
  }
  function addBlock(type: Block["type"]) {
    const block = {
      id: crypto.randomUUID(),
      type,
      content: {
        heading: "Sua próxima boa ideia",
        text: "Escreva sua mensagem aqui.",
        image: "Descrição da imagem",
        button: "Saiba mais",
        divider: "",
      }[type],
      url: type === "button" ? "https://example.com" : "",
      color: "#45354d",
    };
    change({ blocks: [...campaign.blocks, block] });
    setSelected(block.id);
  }
  function moveBlock(id: string, delta: number) {
    const blocks = [...campaign.blocks],
      i = blocks.findIndex((b) => b.id === id),
      next = i + delta;
    if (next < 0 || next >= blocks.length) return;
    [blocks[i], blocks[next]] = [blocks[next], blocks[i]];
    change({ blocks });
  }
  return (
    <>
      <div className="composer-head">
        <button
          className="icon-btn"
          aria-label="Voltar às campanhas"
          onClick={() => (dirty ? setModal("leave") : onBack())}
        >
          <ArrowLeft size={21} />
        </button>
        <div>
          <span className="eyebrow">EMAIL · RASCUNHO</span>
          <h1>{campaign.name || "Sua nova campanha"}</h1>
        </div>
        <div className="composer-save">
          <small>{dirty ? "Alterações não salvas" : "Tudo salvo"}</small>
          <button
            className="btn"
            disabled={busy}
            onClick={() =>
              work(async () => {
                await save();
                notify("Rascunho salvo.");
              })
            }
          >
            <Save size={16} />
            {busy ? "Salvando…" : "Salvar rascunho"}
          </button>
        </div>
      </div>
      <div className="composer-steps">
        {["Configurações", "Conteúdo", "Revisão e teste"].map((label, i) => (
          <button
            key={label}
            className={step === i ? "current" : step > i ? "done" : ""}
            onClick={() => goStep(i)}
            disabled={busy}
          >
            <span>{step > i ? <Check size={15} /> : i + 1}</span>
            {label}
          </button>
        ))}
      </div>
      {error && (
        <div role="alert" className="alert error">
          {error}
        </div>
      )}
      {step === 0 && (
        <div className="composer-config">
          <section className="panel settings-panel">
            <h2>Uma boa mensagem começa aqui</h2>
            <p>Prepare os detalhes que seu público verá na caixa de entrada.</p>
            <Field label="Nome da campanha" hint="Apenas você vê esse nome.">
              <input
                value={campaign.name}
                onChange={(e) => change({ name: e.target.value })}
                placeholder="Ex.: Newsletter de outubro"
                maxLength={160}
                required
              />
            </Field>
            <div className="field-grid">
              <Field label="Nome do remetente">
                <input
                  value={campaign.senderName}
                  onChange={(e) => change({ senderName: e.target.value })}
                />
              </Field>
              <Field label="Email do remetente">
                <input
                  type="email"
                  value={campaign.senderEmail}
                  onChange={(e) => change({ senderEmail: e.target.value })}
                />
              </Field>
            </div>
            <Field label="Email de resposta">
              <input
                type="email"
                value={campaign.replyTo}
                onChange={(e) => change({ replyTo: e.target.value })}
              />
            </Field>
            <Field
              label="Assunto"
              hint={`${campaign.subject.length}/200 caracteres`}
            >
              <input
                value={campaign.subject}
                onChange={(e) => change({ subject: e.target.value })}
                placeholder="O que vai despertar a curiosidade?"
                maxLength={200}
              />
            </Field>
            <Field
              label="Texto de prévia"
              hint="A mensagem que aparece ao lado do assunto."
            >
              <input
                value={campaign.preheader}
                onChange={(e) => change({ preheader: e.target.value })}
                maxLength={200}
              />
            </Field>
            <Field label="Como definir o público?">
              <select
                value={campaign.audienceMode || "segment"}
                onChange={(e) =>
                  change(
                    e.target.value === "fixed"
                      ? {
                          audienceMode: "fixed",
                          audienceName: campaign.audienceName || "Lista revisada",
                          segment: "",
                        }
                      : {
                          audienceMode: "segment",
                          audienceName: "",
                          audienceEmails: [],
                        },
                  )
                }
              >
                <option value="segment">Segmento por tag</option>
                <option value="fixed">Lista fixa revisada</option>
              </select>
            </Field>
            {fixedAudience ? (
              <>
                <Field label="Nome da lista">
                  <input
                    value={campaign.audienceName || ""}
                    onChange={(e) => change({ audienceName: e.target.value })}
                    maxLength={120}
                  />
                </Field>
                <Field
                  label="Emails aprovados"
                  hint="Um por linha. A revisão bloqueia a campanha se algum endereço não estiver inscrito e com consentimento."
                >
                  <textarea
                    value={(campaign.audienceEmails || []).join("\n")}
                    onChange={(e) =>
                      change({
                        audienceEmails: e.target.value
                          .split(/[\s,;]+/)
                          .map((email) => email.trim().toLowerCase())
                          .filter(Boolean),
                      })
                    }
                    rows={8}
                  />
                </Field>
              </>
            ) : (
              <Field label="Para quem vamos escrever?">
                <select
                  value={campaign.segment}
                  onChange={(e) => change({ segment: e.target.value })}
                >
                  <option value="">Todos os contatos inscritos</option>
                  {state.segments.map((s) => (
                    <option key={s.id} value={s.tag}>
                      {s.name} · Tag: {s.tag}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <div className="recipient-info">
              <span>
                <Check size={16} />
              </span>
              <strong>
                {number(eligibleCount)}{" "}
                contatos elegíveis
              </strong>
              <small>
                Consentimento registrado · Cancelados excluídos
                {fixedAudience
                  ? ` · ${number(fixedEmails.size)} endereços na lista`
                  : ""}
              </small>
            </div>
            <button className="btn primary" onClick={() => setStep(1)}>
              Criar conteúdo <ArrowRight size={17} />
            </button>
          </section>
          <aside className="inbox-preview">
            <span className="eyebrow">ASSIM COMEÇA A CONEXÃO</span>
            <div className="inbox-message">
              <span className="contact-avatar">
                {campaign.senderName[0] || "P"}
              </span>
              <div>
                <strong>{campaign.senderName || "Nome do remetente"}</strong>
                <b>{campaign.subject || "Seu assunto aparece aqui"}</b>
                <p>
                  {campaign.preheader ||
                    "O texto de prévia complementa seu assunto."}
                </p>
              </div>
              <small>agora</small>
            </div>
            <p>
              Assuntos claros e uma boa prévia ajudam seu público a reconhecer
              sua mensagem.
            </p>
            <div className="composer-prompt">
              <MailIllustration />
              <h3>
                Uma mensagem.
                <br />
                Muitas possibilidades.
              </h3>
              <p>
                Comece com uma ideia simples e deixe seu conteúdo fazer o resto.
              </p>
            </div>
          </aside>
        </div>
      )}
      {step === 1 && (
        <>
          <div className="editor-toolbar">
            <div className="inline">
              <strong>Seu email, do seu jeito</strong>
              <span className="muted">{campaign.blocks.length} blocos</span>
            </div>
            <div className="inline">
              <button
                className={`icon-btn ${!mobile ? "selected" : ""}`}
                aria-label="Visualizar em desktop"
                onClick={() => setMobile(false)}
              >
                <Monitor size={18} />
              </button>
              <button
                className={`icon-btn ${mobile ? "selected" : ""}`}
                aria-label="Visualizar em celular"
                onClick={() => setMobile(true)}
              >
                <Smartphone size={18} />
              </button>
              <button
                className="btn small"
                onClick={() =>
                  work(async () => {
                    const c = await save();
                    setPreview((await api(`/campaigns/${c.id}/preview`)).html);
                  })
                }
                disabled={busy}
              >
                <Eye size={16} />
                Prévia
              </button>
            </div>
          </div>
          <div className="editor-layout">
            <aside className="block-sidebar">
              <h3>Adicionar bloco</h3>
              <div className="block-grid">
                {blockTypes.map((b) => (
                  <button key={b.type} onClick={() => addBlock(b.type)}>
                    <b.icon size={22} />
                    <span>{b.label}</span>
                  </button>
                ))}
              </div>
              <h3>Estrutura</h3>
              <div className="block-list">
                {campaign.blocks.map((b, i) => (
                  <div
                    key={b.id}
                    className={selected === b.id ? "active" : ""}
                    draggable
                    onDragStart={() => setDragged(b.id)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={() => {
                      const blocks = [...campaign.blocks],
                        from = blocks.findIndex((x) => x.id === dragged);
                      if (from < 0) return;
                      const [item] = blocks.splice(from, 1);
                      blocks.splice(i, 0, item);
                      change({ blocks });
                    }}
                  >
                    <button onClick={() => setSelected(b.id)}>
                      <GripVertical size={15} />
                      <span>
                        {blockTypes.find((t) => t.type === b.type)?.label}
                      </span>
                    </button>
                    <button
                      className="icon-btn"
                      aria-label={`Mover bloco ${i + 1} para cima`}
                      onClick={() => moveBlock(b.id, -1)}
                      disabled={i === 0}
                    >
                      <ArrowUp size={13} />
                    </button>
                    <button
                      className="icon-btn"
                      aria-label={`Mover bloco ${i + 1} para baixo`}
                      onClick={() => moveBlock(b.id, 1)}
                      disabled={i === campaign.blocks.length - 1}
                    >
                      <ArrowDown size={13} />
                    </button>
                  </div>
                ))}
              </div>
              <button
                className="text-link"
                onClick={() => setModal("template")}
              >
                <FileText size={15} />
                Salvar como modelo
              </button>
            </aside>
            <div className={`email-canvas ${mobile ? "mobile-preview" : ""}`}>
              <EmailView
                blocks={campaign.blocks}
                company={campaign.senderName || state.settings.company}
                address={state.settings.address}
                selected={selected}
                onSelect={setSelected}
              />
            </div>
            <aside className="block-properties">
              <h3>Editar bloco</h3>
              {active ? (
                <>
                  <span className="eyebrow">
                    {blockTypes.find((t) => t.type === active.type)?.label}
                  </span>
                  {active.type !== "divider" && (
                    <Field
                      label={
                        active.type === "image"
                          ? "Descrição acessível"
                          : "Conteúdo"
                      }
                    >
                      <textarea
                        rows={active.type === "text" ? 10 : 4}
                        value={active.content}
                        onChange={(e) =>
                          patchBlock({ content: e.target.value })
                        }
                      />
                    </Field>
                  )}
                  {["button", "image"].includes(active.type) && (
                    <Field
                      label={
                        active.type === "image"
                          ? "URL da imagem"
                          : "Link do botão"
                      }
                      hint="Use um endereço https:// completo."
                    >
                      <input
                        type="url"
                        value={active.url}
                        onChange={(e) => patchBlock({ url: e.target.value })}
                      />
                    </Field>
                  )}
                  {["heading", "button"].includes(active.type) && (
                    <Field label="Cor">
                      <div className="color-field">
                        <input
                          type="color"
                          aria-label="Escolher cor"
                          value={active.color}
                          onChange={(e) =>
                            patchBlock({ color: e.target.value })
                          }
                        />
                        <span>{active.color}</span>
                      </div>
                    </Field>
                  )}
                  <button
                    className="text-link danger-text"
                    onClick={() => {
                      change({
                        blocks: campaign.blocks.filter(
                          (b) => b.id !== selected,
                        ),
                      });
                      setSelected(
                        campaign.blocks.find((b) => b.id !== selected)?.id,
                      );
                    }}
                  >
                    <Trash2 size={15} />
                    Excluir bloco
                  </button>
                  <div className="editor-hint">
                    Use <strong>{"{{nome}}"}</strong> para personalizar a
                    mensagem com o nome de cada contato.
                  </div>
                </>
              ) : (
                <p className="muted">Selecione um bloco para editar.</p>
              )}
            </aside>
          </div>
          <div className="editor-bottom">
            <span>O rodapé de cancelamento é incluído automaticamente.</span>
            <button
              className="btn primary"
              disabled={busy}
              onClick={() => goStep(2)}
            >
              Revisar campanha <ArrowRight size={17} />
            </button>
          </div>
        </>
      )}
      {step === 2 && (
        <div className="review-grid">
          <section className="panel settings-panel">
            <span className="eyebrow">QUASE LÁ</span>
            <h2>Uma última olhada.</h2>
            <p>Revise sua mensagem antes de colocá-la em movimento.</p>
            <dl className="details">
              <dt>Assunto</dt>
              <dd>{campaign.subject || "Não definido"}</dd>
              <dt>Remetente</dt>
              <dd>
                {campaign.senderName} &lt;{campaign.senderEmail}&gt;
              </dd>
              <dt>Público</dt>
              <dd>
                {fixedAudience
                  ? campaign.audienceName
                  : campaign.segment || "Todos os contatos"}{" "}
                ·{" "}
                {review?.eligible || 0} elegíveis
                {review?.excluded ? ` · ${review.excluded} excluídos` : ""}
              </dd>
            </dl>
            {review && <CheckList checks={review.checks} />}
            <ApprovalPanel
              campaignId={campaign.id}
              dirty={dirty}
              busy={busy}
              save={save}
              work={work}
              onInspection={setApproval}
            />
                  <ScheduleIntentPanel tenant={state.user.tenant} campaignId={campaign.id} approval={approval} dirty={dirty} busy={busy} />
            <div className="alert">
              {state.provider.ready
                ? "A aprovação da revisão e a disponibilidade do provedor são verificadas separadamente antes do envio."
                : "Confira as condições do provedor em Configurações. Simulações e prévias locais ficam na caixa de teste. O teste técnico, quando habilitado, envia uma mensagem real ao proprietário."}
            </div>
            <div className="review-actions">
              <button
                className="btn"
                disabled={busy}
                onClick={() =>
                  work(async () => {
                    const c = await save();
                    await api(`/campaigns/${c.id}/test`, "POST", {});
                    await refresh();
                    notify("Prévia salva na caixa de teste local.");
                  })
                }
              >
                <FlaskConical size={16} />
                Salvar teste local
              </button>
              {state.provider.testEnabled && (
                <button
                  className="btn"
                  disabled={busy || !state.provider.testReady}
                  onClick={() => {
                    setConfirmName("");
                    setModal("send-test");
                  }}
                >
                  <Send size={16} /> Enviar teste para meu email
                </button>
              )}
              <button
                className="btn primary"
                disabled={
                  busy ||
                  !review?.checks
                    .filter(
                      (c) => c.label !== "Provedor e remetente configurados",
                    )
                    .every((c) => c.ok)
                }
                onClick={() =>
                  work(async () => {
                    const c = await save();
                    const r = await api(
                      `/campaigns/${c.id}/simulate`,
                      "POST",
                      {},
                    );
                    await refresh();
                    notify(`${r.queued} mensagens na fila de simulação local.`);
                    onBack();
                  })
                }
              >
                <Send size={16} />
                Simular campanha
              </button>
              <button
                className="btn"
                disabled={busy}
                onClick={() => setModal("schedule")}
              >
                <Calendar size={16} />
                Agendar teste local
              </button>
              <button
                className="btn"
                disabled={!review?.ready || busy || dirty || !approval?.approval || approval.current !== true || approval.invalidatedAt !== null || approval.approval.invalidated_at !== null || approval.windowState !== "active"}
                onClick={() => setModal("send")}
              >
                <Send size={16} />
                Enviar de verdade
              </button>
            </div>
          </section>
          <div className="review-preview">
            <EmailView
              blocks={campaign.blocks}
              company={campaign.senderName}
              address={state.settings.address}
            />
          </div>
        </div>
      )}
      {preview && (
        <Modal title="Prévia do email" onClose={() => setPreview("")} wide>
          <iframe
            className="email-iframe"
            title="HTML final do email"
            sandbox=""
            srcDoc={preview}
          />
        </Modal>
      )}
      {modal === "template" && (
        <Modal title="Salvar como modelo" onClose={() => setModal(null)}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const data = Object.fromEntries(new FormData(e.currentTarget));
              work(async () => {
                await api("/templates", "POST", {
                  ...data,
                  blocks: campaign.blocks,
                });
                await refresh();
                setModal(null);
                notify("Modelo salvo para suas próximas campanhas.");
              });
            }}
          >
            <Field label="Nome do modelo">
              <input
                name="name"
                required
                defaultValue={campaign.name || "Meu modelo"}
              />
            </Field>
            <Field label="Categoria">
              <input name="category" defaultValue="Meus modelos" required />
            </Field>
            <button className="btn primary full" disabled={busy}>
              Salvar modelo
            </button>
          </form>
        </Modal>
      )}
      {modal === "schedule" && (
        <Modal title="Agendar teste local" onClose={() => setModal(null)}>
          <p className="muted">
            Este agendamento gera emails na caixa de teste. O servidor deve
            estar em execução no horário escolhido.
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const value = new FormData(e.currentTarget).get("date") as string;
              work(async () => {
                const c = await save();
                await api(`/campaigns/${c.id}/schedule`, "POST", {
                  date: new Date(value).toISOString(),
                });
                await refresh();
                notify("Teste local agendado.");
                onBack();
              });
            }}
          >
            <Field label="Data e horário (horário do seu navegador)">
              <input type="datetime-local" name="date" required />
            </Field>
            {error && (
              <p role="alert" className="form-error">
                {error}
              </p>
            )}
            <button className="btn primary full" disabled={busy}>
              Agendar teste
            </button>
          </form>
        </Modal>
      )}
      {modal === "send" && (
        <Modal title="Confirmar envio real" onClose={() => setModal(null)}>
          <p>
            Ao confirmar, a campanha entrará na fila do Posta para enviar emails
            a <strong>{review?.eligible} contatos</strong>, conforme as condições
            de envio.
          </p>
          <Field label={`Digite o nome da campanha: ${campaign.name}`}>
            <input
              value={confirmName}
              onChange={(e) => setConfirmName(e.target.value)}
            />
          </Field>
          <button
            className="btn primary full"
            disabled={confirmName !== campaign.name || busy}
            onClick={() =>
              work(async () => {
                const c = await save();
                if (!approval) throw new Error("Revise e aprove a campanha antes de enviar.");
                const latest = await api<ApprovalInspection>(`/campaigns/${encodeURIComponent(c.id)}/revisions/${encodeURIComponent(approval.id)}`);
                setApproval(latest);
                if (latest.id !== approval.id || latest.current !== true || latest.invalidatedAt !== null || !latest.approval || latest.approval.invalidated_at !== null || latest.windowState !== "active") throw new Error("A aprovação não está válida para esta janela. Consulte a revisão e crie outra se necessário.");
                await api(`/campaigns/${c.id}/send`, "POST", { confirmName });
                await refresh();
                notify("Campanha colocada na fila do Posta. Confira o andamento no relatório; a inclusão na fila não confirma aceite ou entrega.");
                onBack();
              })
            }
          >
            Confirmar e enviar
          </button>
          {error && <p role="alert">{error}</p>}
        </Modal>
      )}
      {modal === "send-test" && (
        <Modal title="Enviar teste técnico" onClose={() => setModal(null)}>
          <p>
            Enviar uma mensagem real somente para{" "}
            <strong>{state.provider.testRecipient}</strong>.
          </p>
          <p className="muted">
            O rascunho será mantido. O teste terá o assunto “[TESTE INTERNO]{" "}
            {campaign.subject}”. Os dados do rodapé continuam editáveis em
            Configurações; campanhas exigem endereço físico preenchido.
          </p>
          <Field label={`Digite o nome da campanha: ${campaign.name}`}>
            <input
              value={confirmName}
              onChange={(e) => setConfirmName(e.target.value)}
            />
          </Field>
          <button
            className="btn primary full"
            disabled={busy || confirmName !== campaign.name}
            onClick={() =>
              work(async () => {
                const c = await save();
                await api(`/campaigns/${c.id}/send-test`, "POST", {
                  email: state.provider.testRecipient,
                  confirmName,
                });
                await refresh();
                setModal(null);
                notify(
                  "Teste aceito pelo SES. Confira o evento de entrega na Caixa de teste.",
                );
              })
            }
          >
            Confirmar e enviar teste
          </button>
          {error && <p role="alert">{error}</p>}
        </Modal>
      )}
      {modal === "leave" && (
        <Modal
          title="Você tem alterações não salvas"
          onClose={() => setModal(null)}
        >
          <p>Salve o rascunho para continuar depois.</p>
          <div className="inline">
            <button className="btn" onClick={onBack}>
              Descartar alterações
            </button>
            <button
              className="btn primary"
              disabled={busy}
              onClick={() =>
                work(async () => {
                  await save();
                  onBack();
                })
              }
            >
              Salvar e sair
            </button>
          </div>
          {error && <p role="alert">{error}</p>}
        </Modal>
      )}
    </>
  );
}
function MailIllustration() {
  return (
    <div className="mail-illustration">
      <Send size={58} strokeWidth={1.2} />
      <span>✦</span>
    </div>
  );
}
