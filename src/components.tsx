import {
  useEffect,
  useRef,
  useId,
  Children,
  cloneElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { X, ArrowRight, Mail, Check } from "lucide-react";
import type { Block } from "./types";
export const statusLabel: Record<string, string> = {
  configured: "Configurado",
  not_configured: "Não configurado",
  draft: "Rascunho",
  scheduled: "Agendada",
  sent: "Enviada",
  simulated: "Simulada",
  queued: "Na fila",
  paused: "Pausada",
  cancelled: "Cancelada",
  failed: "Falhou",
  accepted: "Aceita pelo provedor",
  delivered: "Entregue ao servidor",
  bounced: "Devolvida",
  complained: "Reclamação",
  preview: "Prévia local",
  suppressed: "Suprimido",
  processing: "Processando",
};
export function Badge({ status }: { status: string }) {
  return (
    <span className={`badge ${status}`}>
      <span />
      {statusLabel[status] || status}
    </span>
  );
}
export function Empty({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      <div className="empty-icon">
        <Mail size={30} />
      </div>
      <h3>{title}</h3>
      <p>{description}</p>
      {action}
    </div>
  );
}
export function Modal({
  title,
  children,
  onClose,
  wide = false,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const prior = document.activeElement as HTMLElement;
    const root = document.querySelector("[data-modal]") as HTMLElement;
    root?.focus();
    const handle = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
      if (e.key === "Tab" && root) {
        const nodes = Array.from(
          root.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input, textarea, select, [tabindex="0"]',
          ),
        );
        const first = nodes[0],
          last = nodes[nodes.length - 1];
        if (
          e.shiftKey &&
          (document.activeElement === first || document.activeElement === root)
        ) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener("keydown", handle);
    return () => {
      document.removeEventListener("keydown", handle);
      prior?.focus();
    };
  }, []);
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        className={`modal ${wide ? "wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        data-modal
      >
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-btn" aria-label="Fechar" onClick={onClose}>
            <X size={21} />
          </button>
        </div>
        {children}
      </section>
    </div>
  );
}
export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
}) {
  const id = useId();
  let assigned = false;
  const controls = Children.map(children, (child) => {
    if (!assigned && isValidElement(child) && child.type !== "datalist") {
      assigned = true;
      return cloneElement(
        child as ReactElement<{ id?: string; "aria-describedby"?: string }>,
        { id, "aria-describedby": hint ? `${id}-hint` : undefined },
      );
    }
    return child;
  });
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {controls}
      {hint && <small id={`${id}-hint`}>{hint}</small>}
    </div>
  );
}
export function EmailView({
  blocks,
  company = "POSTA",
  address = "Endereço da empresa",
  selected,
  onSelect,
}: {
  blocks: Block[];
  company?: string;
  address?: string;
  selected?: string;
  onSelect?: (id: string) => void;
}) {
  return (
    <div className="email-paper">
      <div className="email-brand">{company}</div>
      {blocks.map((b) => (
        <div
          key={b.id}
          tabIndex={onSelect ? 0 : undefined}
          role={onSelect ? "button" : undefined}
          aria-label={onSelect ? `Editar bloco ${b.type}` : undefined}
          className={`email-block ${selected === b.id ? "selected" : ""}`}
          onClick={() => onSelect?.(b.id)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onSelect?.(b.id);
          }}
        >
          {b.type === "heading" && (
            <h1 style={{ color: b.color }}>{b.content || "Seu título aqui"}</h1>
          )}
          {b.type === "text" && <p>{b.content || "Escreva sua mensagem…"}</p>}
          {b.type === "button" && (
            <span className="email-cta" style={{ background: b.color }}>
              {b.content || "Saiba mais"} <ArrowRight size={15} />
            </span>
          )}
          {b.type === "image" &&
            (b.url && /^https?:\/\//.test(b.url) ? (
              <img src={b.url} alt={b.content} />
            ) : (
              <div className="image-placeholder">
                Adicione a URL da sua imagem
              </div>
            ))}
          {b.type === "divider" && <hr />}
        </div>
      ))}
      <footer>
        {company}
        <br />
        {address}
        <br />
        <br />
        Você escolheu receber nossas novidades.
        <br />
        <u>Cancelar inscrição</u>
      </footer>
    </div>
  );
}
export function CheckList({
  checks,
}: {
  checks: { label: string; ok: boolean }[];
}) {
  return (
    <div className="checklist">
      {checks.map((c) => (
        <div key={c.label}>
          <span className={c.ok ? "check-ok" : "check-pending"}>
            {c.ok ? <Check size={16} /> : <span>!</span>}
          </span>
          {c.label}
          <small>{c.ok ? "Pronto" : "Pendente"}</small>
        </div>
      ))}
    </div>
  );
}
