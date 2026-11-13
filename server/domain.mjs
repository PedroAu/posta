import { z } from "zod";
export const blockSchema = z.object({
  id: z.string().max(100),
  type: z.enum(["heading", "text", "button", "image", "divider"]),
  content: z.string().max(10000).default(""),
  url: z.string().max(2000).default(""),
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .default("#45354d"),
});
export const campaignSchema = z.object({
  name: z.string().trim().min(1).max(160),
  subject: z.string().max(200).default(""),
  preheader: z.string().max(200).default(""),
  senderName: z.string().max(100).default(""),
  senderEmail: z.union([z.email(), z.literal("")]).default(""),
  replyTo: z.union([z.email(), z.literal("")]).default(""),
  audienceMode: z.enum(["segment", "fixed"]).default("segment"),
  audienceName: z.string().trim().max(120).default(""),
  audienceEmails: z
    .array(z.string().trim().toLowerCase().pipe(z.email()))
    .max(15000)
    .transform((emails) => [...new Set(emails)])
    .default([]),
  segment: z.string().max(100).default(""),
  blocks: z.array(blockSchema).max(80).default([]),
  scheduledAt: z.string().nullable().default(null),
}).superRefine((campaign, context) => {
  if (campaign.audienceMode === "fixed" && !campaign.audienceName)
    context.addIssue({
      code: "custom",
      path: ["audienceName"],
      message: "Identifique a lista fixa.",
    });
  if (campaign.audienceMode === "fixed" && !campaign.audienceEmails.length)
    context.addIssue({
      code: "custom",
      path: ["audienceEmails"],
      message: "A lista fixa precisa ter pelo menos um email.",
    });
  if (campaign.audienceMode === "fixed" && campaign.segment)
    context.addIssue({
      code: "custom",
      path: ["segment"],
      message: "Uma campanha com lista fixa não pode usar segmento.",
    });
});
export const contactSchema = z.object({
  name: z.string().trim().min(1).max(150),
  email: z
    .string()
    .trim()
    .pipe(z.email())
    .transform((s) => s.toLowerCase()),
  tag: z.string().trim().max(80).default(""),
  status: z.enum(["subscribed", "unsubscribed"]).default("subscribed"),
  consent: z.boolean().default(false),
  source: z.string().max(200).default("Cadastro manual"),
});
export function escapeHtml(value = "") {
  return String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
}
export function safeUrl(value) {
  try {
    const u = new URL(value);
    return ["https:", "http:"].includes(u.protocol) ? escapeHtml(u.href) : "";
  } catch {
    return "";
  }
}
export function renderEmail(
  campaign,
  contact = { name: "Pessoa" },
  settings = {},
  unsubscribeUrl = "#",
  options = {},
) {
  const text = (s) =>
    escapeHtml(String(s).replaceAll("{{nome}}", contact.name || "Pessoa"));
  const content = campaign.blocks
    .map((b) => {
      const color = /^#[0-9a-f]{6}$/i.test(b.color) ? b.color : "#45354d";
      if (b.type === "heading")
        return `<h1 style="font-size:30px;line-height:1.25;color:${color}">${text(b.content)}</h1>`;
      if (b.type === "text")
        return `<p style="font-size:16px;line-height:1.8;color:#4c4953">${text(b.content).replaceAll("\n", "<br>")}</p>`;
      if (b.type === "button")
        return `<p style="margin:30px 0"><a href="${safeUrl(b.url) || "#"}" style="background:${color};color:white;padding:15px 25px;border-radius:5px;text-decoration:none;display:inline-block">${text(b.content)}</a></p>`;
      if (b.type === "image")
        return safeUrl(b.url)
          ? `<img src="${safeUrl(b.url)}" alt="${text(b.content)}" width="536" style="max-width:100%;height:auto;border-radius:6px">`
          : "";
      return '<hr style="border:0;border-top:1px solid #e9e6e0;margin:30px 0">';
    })
    .join("");
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#f3f1ed;font-family:Arial,sans-serif"><div style="display:none;max-height:0;overflow:hidden">${text(campaign.preheader)}</div><table role="presentation" width="100%"><tr><td align="center" style="padding:32px 12px"><table role="presentation" width="600" style="width:100%;max-width:600px;background:white;border-radius:8px"><tr><td style="padding:32px"><p style="font-size:13px;letter-spacing:2px;font-weight:bold;color:#6c5d75">${text(campaign.senderName || settings.company || "POSTA")}</p>${content}<hr style="border:0;border-top:1px solid #e9e6e0;margin-top:40px"><p style="font-size:11px;line-height:1.7;color:#777">${text(settings.company || "Posta")}<br>${text(settings.address || "Endereço do remetente a configurar")}<br>${options.internalTest ? "Teste técnico solicitado pelo proprietário. Esta mensagem não foi enviada à base de contatos." : "Você recebeu este email porque se inscreveu para receber nossas novidades."}<br><a href="${escapeHtml(unsubscribeUrl)}" style="color:#777">Cancelar inscrição</a></p></td></tr></table></td></tr></table></body></html>`;
}
export function hasPostalAddress(value) {
  const address = String(value || "").trim();
  return !!address && !z.email().safeParse(address).success;
}
export function eligibleContacts(campaign, contacts) {
  const fixed = campaign.audienceMode === "fixed";
  const audience = new Set(
    (campaign.audienceEmails || []).map((email) =>
      String(email).trim().toLowerCase(),
    ),
  );
  return contacts.filter(
    (contact) =>
      contact.status === "subscribed" &&
      contact.consent &&
      (fixed
        ? audience.has(String(contact.email).trim().toLowerCase())
        : !campaign.segment || contact.tag === campaign.segment),
  );
}
export function checkCampaign(campaign, contacts, settings, provider) {
  const eligible = eligibleContacts(campaign, contacts);
  const fixed = campaign.audienceMode === "fixed";
  const requested = fixed ? new Set(campaign.audienceEmails || []).size : null;
  const checks = [
    { label: "Assunto preenchido", ok: !!campaign.subject.trim() },
    {
      label: "Remetente e resposta definidos",
      ok:
        !!campaign.senderName.trim() &&
        !!campaign.senderEmail &&
        !!campaign.replyTo,
    },
    {
      label: "Conteúdo do email",
      ok: campaign.blocks.some((b) => b.type !== "divider" && b.content.trim()),
    },
    { label: "Público com consentimento", ok: eligible.length > 0 },
    ...(fixed
      ? [
          {
            label: "Lista fixa reconciliada",
            ok: eligible.length === requested,
          },
        ]
      : []),
    {
      label: "Endereço postal da empresa",
      ok: hasPostalAddress(settings.address),
    },
    {
      label: "Links válidos",
      ok: campaign.blocks.every(
        (b) => !["button", "image"].includes(b.type) || !!safeUrl(b.url),
      ),
    },
    {
      label: "Provedor e remetente configurados",
      ok: !!provider.ready && campaign.senderEmail === provider.sender,
    },
  ];
  return {
    checks,
    eligible: eligible.length,
    requested,
    excluded: fixed ? requested - eligible.length : 0,
    ready: checks.every((c) => c.ok),
  };
}
