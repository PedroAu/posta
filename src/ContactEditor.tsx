import { useState, type FormEvent } from "react";
import { api } from "./api";
import { Field } from "./components";
import type { Contact } from "./types";

export default function ContactEditor({
  contact,
  tags,
  onSaved,
  onCancel,
  onReload,
}: {
  contact: Contact;
  tags: string[];
  onSaved: (contact: Contact) => Promise<void>;
  onCancel: () => void;
  onReload: () => Promise<void>;
}) {
  const [name, setName] = useState(contact.name);
  const [tag, setTag] = useState(contact.tag);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await api<Contact>(`/contacts/${contact.id}`, "PATCH", {
        name,
        tag,
        expected: { name: contact.name, tag: contact.tag },
      });
      await onSaved(result);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={save}>
      <Field label="Nome do contato">
        <input
          value={name}
          maxLength={150}
          onChange={(e) => setName(e.target.value)}
          required
        />
      </Field>
      <Field
        label="Tag do contato"
        hint="Deixe vazio para remover a tag. Uma nova tag pode ser usada ao criar um segmento."
      >
        <input
          value={tag}
          maxLength={80}
          onChange={(e) => setTag(e.target.value)}
          list="contact-edit-tags"
        />
        <datalist id="contact-edit-tags">
          {tags.map((tag) => (
            <option key={tag} value={tag} />
          ))}
        </datalist>
      </Field>
      <p className="muted">
        O email permanece {contact.email}. A edição preserva consentimento,
        origem e cancelamento. Nome e tag serão usados nas próximas filas;
        mensagens já enfileiradas mantêm o público e o conteúdo originais.
      </p>
      {error && (
        <div>
          <p role="alert">{error}</p>
          <button
            className="btn"
            type="button"
            disabled={busy}
            onClick={async () => {
              try {
                await onReload();
                setError("");
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            Recarregar detalhes
          </button>
        </div>
      )}
      <div className="inline">
        <button className="btn primary" disabled={busy || !name.trim()}>
          {busy ? "Salvando…" : "Salvar alterações"}
        </button>
        <button
          className="btn"
          type="button"
          disabled={busy}
          onClick={onCancel}
        >
          Voltar aos detalhes
        </button>
      </div>
    </form>
  );
}
