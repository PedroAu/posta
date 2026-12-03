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
export { escapeHtml, safeUrl, renderEmail, hasPostalAddress, eligibleContacts, checkCampaign } from "./domain-content.mjs";
