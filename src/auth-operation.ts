// Only operation UUIDs are retained. Passwords, cookies and authentication
// results are never put in browser storage. An uncertain attempt keeps its UUID.
const pending = new Map<string, string>();
function key(path: string, body: unknown): string | null {
  if (path === "/auth/logout") return "posta.auth.operation.logout";
  if (path !== "/auth/login" || !body || typeof body !== "object" || !("email" in body) || typeof body.email !== "string") return null;
  return `posta.auth.operation.login.${body.email.toLowerCase()}`;
}
export function authOperation(path: string, body: unknown): { id: string; complete(): void } | null {
  const name = key(path, body);
  if (!name) return null;
  let id = pending.get(name);
  try { id ??= sessionStorage.getItem(name) ?? undefined; } catch { /* Storage may be unavailable; keep this page's attempt. */ }
  if (!id || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) id = crypto.randomUUID();
  pending.set(name, id);
  try { sessionStorage.setItem(name, id); } catch { /* The in-memory attempt remains stable. */ }
  const operationId = id;
  return { id, complete() {
    if (pending.get(name) === operationId) pending.delete(name);
    try { if (sessionStorage.getItem(name) === operationId) sessionStorage.removeItem(name); } catch { /* No persisted copy exists. */ }
  } };
}
