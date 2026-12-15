// Internal delivery adapter logic, not composed into the running app while the
// production guard is closed. ESM privacy is not a sandbox against privileged
// code. A future trusted coordinator must supply bounded SES/SMTP clients only
// after the ADR-014/017 fence and durable-ingress barriers are proven.
import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { capturedAttemptId } from "./attempt-delivery-binding.mjs";
import { registerV2DeliveryAdapter } from "./v2-delivery-registry.mjs";
export { assertV2DeliveryAdapter } from "./v2-delivery-registry.mjs";

export function createDeliveryCore(env, diagnostics, { sesClient, transport } = {}) {
  if (!diagnostics || typeof diagnostics.status !== "function" || typeof diagnostics.refresh !== "function" || typeof diagnostics.remaining !== "function") throw new Error("Diagnóstico indisponível.");
  const mode = diagnostics.mode;
  const owner = diagnostics.owner;
  const sender = env.VERIFIED_SENDER_EMAIL || "";
  const appUrl = (env.APP_URL || "http://127.0.0.1:4311").replace(/\/$/, "");
  const configurationSet = env.SES_CONFIGURATION_SET;
  let sendsAfterCheck = 0;
  let lastSentAt = 0;
  const remaining = () => Math.max(0, diagnostics.remaining() - sendsAfterCheck);
  async function refresh() { await diagnostics.refresh(); sendsAfterCheck = 0; }
  async function deliver(job, attemptId) {
    if (mode === "ses") {
      const test = job.mode === "ses-test";
      const availability = diagnostics.status({ email: owner });
      if (test && (job.email !== owner || !availability.testReady)) throw new Error("internal test unavailable");
      if (!(test ? availability.testReady : availability.ready) || remaining() < 1 || Date.now() - lastSentAt < 1000) throw new Error("SES unavailable");
      if (JSON.parse(job.sender).address !== sender) throw new Error("sender mismatch");
      if (typeof sesClient?.send !== "function") throw new Error("SES client unavailable");
      lastSentAt = Date.now();
      sendsAfterCheck++;
      const response = await sesClient.send(new SendEmailCommand({
        FromEmailAddress: sender,
        Destination: { ToAddresses: [job.email] },
        ReplyToAddresses: job.reply_to ? [job.reply_to] : undefined,
        ConfigurationSetName: configurationSet,
        EmailTags: [{ Name: "posta_job", Value: job.id }, ...(attemptId ? [{ Name: "posta_attempt", Value: attemptId }] : [])],
        Content: { Simple: { Subject: { Data: job.subject, Charset: "UTF-8" }, Body: { Html: { Data: job.html, Charset: "UTF-8" } }, Headers: [
          { Name: "List-Unsubscribe", Value: `<${appUrl}/u/${job.token}/one-click>` },
          { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
        ] } },
      }), { abortSignal: AbortSignal.timeout(12000) });
      // The provider may have accepted the message even if its response is
      // malformed. Throw so the caller records uncertainty instead of an
      // accepted job with an uncorrelatable identifier.
      if (typeof response?.MessageId !== "string" || !/^[\x21-\x7e]{1,200}$/.test(response.MessageId)) throw new Error("Invalid provider message id");
      return response.MessageId;
    }
    if (mode !== "smtp" || typeof transport?.sendMail !== "function") throw new Error("SMTP transport unavailable");
    const result = await transport.sendMail({
      from: JSON.parse(job.sender), to: job.email, replyTo: job.reply_to,
      subject: job.subject, html: job.html, messageId: `<${job.id}@${new URL(appUrl).hostname}>`,
      headers: { "List-Unsubscribe": `<${appUrl}/u/${job.token}/one-click>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    });
    // A single recipient was requested. A nonempty accepted array alone does
    // not prove that recipient was accepted; an inconsistent response leaves
    // the result ambiguous because the SMTP transaction has already run.
    const address = (entry) => typeof entry === "string" ? entry : entry && typeof entry === "object" ? entry.address : undefined;
    if (typeof job.email !== "string" || !Array.isArray(result?.accepted) || result.accepted.length !== 1 || typeof address(result.accepted[0]) !== "string" || address(result.accepted[0]).toLowerCase() !== job.email.toLowerCase() || (result.rejected !== undefined && (!Array.isArray(result.rejected) || result.rejected.length !== 0))) throw new Error("SMTP acceptance uncertain");
    return result.messageId || job.id;
  }
  async function send(job) {
    if (capturedAttemptId(job) !== undefined) throw new Error("V2 delivery requires sendV2");
    return deliver(job, undefined);
  }
  async function sendV2(job) {
    const attemptId = capturedAttemptId(job);
    if (attemptId === undefined) throw new Error("SES attempt identity unavailable");
    return deliver(job, attemptId);
  }
  const delivery = Object.freeze({ mode, owner, status: diagnostics.status, refresh, send, sendV2, remaining, canSendNow: () => Date.now() - lastSentAt >= 1000 });
  registerV2DeliveryAdapter(sendV2, Object.freeze({delivery,mode,owner,sender,appUrl,configurationSet,
    hasClient:typeof sesClient?.send === 'function'}));
  return delivery;
}
