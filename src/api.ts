import { queueOperation } from "./queue-operation";
import { authOperation } from "./auth-operation";
export async function api<T = any>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const queue = method === "POST" ? queueOperation(path) : null;
  const operation = method === "POST" ? (authOperation(path, body) ?? queue) : null;
  const response = await fetch(`/api${path}`, {
    method,
    signal,
    headers: { "X-Posta-Request": "1", ...(operation ? { "X-Posta-Operation-Id": operation.id } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  // A terminal conflict means the old session was revoked/expired; the next
  // explicit attempt may start anew. Never retry automatically.
  if (response.ok || response.status === 409 || (queue && response.status === 404)) operation?.complete();
  if (!response.ok) {
    const reference =
      path === "/contacts/import" ? response.headers.get("X-Request-Id") : null;
    throw new Error(
      (data.error || "Não foi possível concluir.") +
        (reference ? ` Referência: ${reference}` : ""),
    );
  }
  return data;
}
export const number = (n: number) => new Intl.NumberFormat("pt-BR").format(n);
export const date = (s: string) =>
  new Intl.DateTimeFormat("pt-BR", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "America/Sao_Paulo",
  }).format(new Date(s));
export function download(
  filename: string,
  content: string,
  type = "text/csv;charset=utf-8",
) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export const csvCell = (s: string) =>
  '\"' +
  (/^[=+\-@\t\r]/.test(s) ? "'" : "") +
  s.replaceAll('\"', '\"\"') +
  '\"';
