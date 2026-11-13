export type Block = {
  id: string;
  type: "heading" | "text" | "button" | "image" | "divider";
  content: string;
  url: string;
  color: string;
};
export type Campaign = {
  id: string;
  name: string;
  subject: string;
  preheader: string;
  senderName: string;
  senderEmail: string;
  replyTo: string;
  audienceMode: "segment" | "fixed";
  audienceName: string;
  audienceEmails: string[];
  segment: string;
  blocks: Block[];
  status: string;
  scheduledAt: string | null;
  created: string;
  sentAt?: string;
  demoMetrics?: { sent: number; opens: number; clicks: number };
  error?: string;
  sendMode?: "local" | "ses" | "smtp";
  pauseReason?: string;
  queueRevision?: number;
};
export type Contact = {
  id: string;
  name: string;
  email: string;
  tag: string;
  status: string;
  consent: boolean;
  source: string;
  created: string;
};
export type Template = {
  id: string;
  name: string;
  category: string;
  accent: string;
  blocks: Block[];
};
export type Segment = { id: string; name: string; tag: string };
export type Automation = {
  id: string;
  name: string;
  trigger: string;
  tag: string;
  steps: { type: "wait" | "email"; value: string }[];
  status: string;
  runs: number;
};
export type User = {
  id: string;
  name: string;
  email: string;
  tenant: string;
  workspace: string;
  demo: boolean;
};
export type Settings = {
  company: string;
  address: string;
  senderName: string;
  senderEmail: string;
  replyTo: string;
};
export type Job = {
  id: string;
  campaign: string;
  email: string;
  status: string;
  mode: string;
  subject: string;
  created: string;
  error?: string;
  provider_id?: string;
  delivery_status?: string;
};
export type Provider = {
  ready: boolean;
  testEnabled: boolean;
  testReady: boolean;
  testRecipient: string;
  sender: string;
  mode: "smtp" | "ses";
  region: string;
  identity: string;
  canCheck: boolean;
  diagnostics?: {
    checkedAt: string | null;
    error: string;
    checks: { label: string; ok: boolean }[];
    account: {
      sandbox: boolean;
      sendingEnabled: boolean;
      max24HourSend: number;
      maxSendRate: number;
      remaining: number;
    } | null;
    identity: {
      verified: boolean;
      dkimStatus: string;
      dns: { type: string; name: string; value: string }[];
    } | null;
  };
};
export type State = {
  user: User;
  settings: Settings;
  provider: Provider;
  contacts: Contact[];
  campaigns: Campaign[];
  templates: Template[];
  segments: Segment[];
  automations: Automation[];
  inbox: Job[];
  deliveryStats: { campaign: string; status: string; count: number }[];
  feedbackStats: { status: string; count: number }[];
  dailyStats: { day: string; count: number }[];
};
export type Review = {
  checks: { label: string; ok: boolean }[];
  eligible: number;
  requested: number | null;
  excluded: number;
  ready: boolean;
};
export type ApprovalInspection = {
  id: string;
  versionHash: string;
  audienceHash: string;
  window: { purpose: string; windowStart: string; windowEnd: string };
  content: Pick<Campaign, "name" | "subject" | "preheader" | "senderName" | "senderEmail" | "replyTo" | "audienceMode" | "audienceName" | "segment" | "blocks">;
  footer: { company: string; address: string };
  checks: { label: string; ok: boolean }[];
  counts: { requested: number; eligible: number; excluded: number };
  invalidatedAt: string | null;
  invalidationReason: string | null;
  approval: { id: string; actor: string; approved_at: string; invalidated_at: string | null; invalidation_reason: string | null } | null;
  current: boolean;
  windowState: "before" | "active" | "expired";
};
