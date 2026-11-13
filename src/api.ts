export async function api<T = any>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    signal,
    headers: { "X-Posta-Request": "1", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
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
