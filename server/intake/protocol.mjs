// Protocol validation for the dedicated intake receiver. This module has no
// storage access and never authenticates a token or acknowledges an intent.
const utf8 = new TextDecoder("utf-8", { fatal: true });
export class InvalidIntakeRequest extends Error {}

function invalid() { throw new InvalidIntakeRequest("invalid intake request"); }
function bytesText(body) {
  if (!Buffer.isBuffer(body) || body.length > 16384) invalid();
  try { return utf8.decode(body); } catch { invalid(); }
}

// Static 503 for the manual form only. Omit action, token and named controls:
// the browser resubmits the existing empty form only on a new user action.
export const MANUAL_UNSUBSCRIBE_UNCONFIRMED = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Descadastro não confirmado · Posta</title></head>
<body><main><h1>Descadastro não confirmado</h1>
<p>Não conseguimos confirmar seu pedido de descadastro. Você pode tentar novamente.</p>
<form method="post"><button type="submit">Tentar novamente</button></form>
</main></body></html>`;

// The existing manual confirmation form submits no fields. Accept only that
// empty form (including a missing Content-Type for an empty POST); never treat
// a JSON or arbitrary-body POST as a confirmation request.
export function validateManualConfirmation(contentType, body) {
  if (body !== undefined && (!Buffer.isBuffer(body) || body.length !== 0)) invalid();
  if (contentType === undefined) return;
  if (typeof contentType !== "string" || !/^application\/x-www-form-urlencoded(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(contentType)) invalid();
}

// An exact single field is required; URLSearchParams alone accepts malformed
// percent escapes, hence validate the raw encoding before decoding.
export async function validateOneClick(contentType, body) {
  const input = bytesText(body);
  if (typeof contentType !== "string") invalid();
  if (/^application\/x-www-form-urlencoded(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(contentType)) {
    if (/%(?![0-9a-f]{2})/i.test(input)) invalid();
    let decoded;
    try { decoded = decodeURIComponent(input.replace(/\+/g, " ")); } catch { invalid(); }
    // Decode each component separately so encoded & or = cannot add fields.
    const parts = input.split("&");
    if (parts.length !== 1 || parts[0].split("=").length !== 2) invalid();
    if (decoded !== "List-Unsubscribe=One-Click") invalid();
    return;
  }
  const match = /^multipart\/form-data\s*;\s*boundary\s*=\s*(?:"([A-Za-z0-9'()+_,.\/:=?-]{1,70})"|([A-Za-z0-9'()+_,.\/:=?-]{1,70}))\s*$/i.exec(contentType);
  if (!match) invalid();
  const boundary = match[1] || match[2];
  // Reject preamble, epilogue and incomplete boundaries, even if the parser
  // would otherwise tolerate them. Request.formData is used only after the
  // entire byte-limited body has been obtained.
  if (!input.startsWith(`--${boundary}\r\n`) || !input.endsWith(`\r\n--${boundary}--\r\n`)) invalid();
  let form;
  try { form = await new Request("http://127.0.0.1/", { method: "POST", headers: { "content-type": contentType }, body }).formData(); }
  catch { invalid(); }
  const entries = [...form.entries()];
  if (entries.length !== 1 || entries[0][0] !== "List-Unsubscribe" || entries[0][1] !== "One-Click") invalid();
}
