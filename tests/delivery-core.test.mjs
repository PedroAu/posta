import test from "node:test";
import assert from "node:assert/strict";
import { assertV2DeliveryAdapter, createDeliveryCore } from "../server/delivery-core.mjs";
import { captureAttemptDelivery } from "../server/attempt-delivery-binding.mjs";

const env = { APP_URL: "https://posta.example.invalid", VERIFIED_SENDER_EMAIL: "owner@example.invalid", SES_CONFIGURATION_SET: "fixture" };
const job = { id: "fixture-job", email: "person@example.invalid", mode: "ses", sender: JSON.stringify({ name: "Dono", address: env.VERIFIED_SENDER_EMAIL }), reply_to: "reply@example.invalid", subject: "Assunto", html: "<p>Teste</p>", token: "synthetic-token" };
const diagnostics = (mode) => ({ mode, owner: env.VERIFIED_SENDER_EMAIL, status: () => ({ ready: true, testReady: true }), refresh: async () => {}, remaining: () => 10 });

test("marca V2 aceita somente método exato emitido pelo adaptador", () => {
  const adapter = createDeliveryCore(env, diagnostics("ses"), {});
  assert.doesNotThrow(() => assertV2DeliveryAdapter(adapter.sendV2));
  for (const candidate of [adapter.send, (...args) => adapter.sendV2(...args), adapter.sendV2.bind(null), () => {}]) {
    assert.throws(() => assertV2DeliveryAdapter(candidate), /adapter unavailable/);
  }
});

test("adaptador SES real constrói pedido completo usando apenas cliente sintético", async () => {
  const commands = [];
  const adapter = createDeliveryCore(env, diagnostics("ses"), { sesClient: { async send(command, options) { commands.push({ command, options }); return { MessageId: "synthetic-id" }; } } });
  const attemptId = "12345678-1234-4234-8234-123456789abc";
  assert.equal(await adapter.sendV2(captureAttemptDelivery(job, attemptId)), "synthetic-id");
  assert.equal(commands.length, 1);
  assert.equal(commands[0].command.constructor.name, "SendEmailCommand");
  assert.deepEqual(commands[0].command.input.EmailTags, [{ Name: "posta_job", Value: job.id }, { Name: "posta_attempt", Value: attemptId }]);
  assert.deepEqual(commands[0].command.input.Destination.ToAddresses, [job.email]);
  assert.equal(commands[0].command.input.Content.Simple.Headers[1].Value, "List-Unsubscribe=One-Click");
  assert.equal(commands[0].command.input.Content.Simple.Headers[0].Value, `<${env.APP_URL}/u/${job.token}/one-click>`);
  assert.equal(commands[0].options.abortSignal instanceof AbortSignal, true);
});

test("adaptador V2 recusa cópia ou ausência de vínculo antes de chamar SES", async () => {
  let calls = 0;
  const adapter = createDeliveryCore(env, diagnostics("ses"), { sesClient: { async send() { calls++; return { MessageId: "fixture" }; } } });
  const captured = captureAttemptDelivery(job, "12345678-1234-4234-8234-123456789abc");
  for (const value of [job, { ...captured }, { ...job, postaAttemptId: "12345678-1234-4234-8234-123456789abc" }]) {
    await assert.rejects(adapter.sendV2(value), /attempt identity unavailable/);
  }
  await assert.rejects(adapter.send(captured), /requires sendV2/);
  assert.equal(calls, 0);
  assert.equal(adapter.remaining(), 10);
});

test("adaptador legado ignora tentativa fornecida como propriedade e preserva tag existente", async () => {
  const calls = [];
  const adapter = createDeliveryCore(env, diagnostics("ses"), { sesClient: { async send(command) { calls.push(command.input); return { MessageId: "synthetic-id" }; } } });
  await adapter.send({ ...job, postaAttemptId: "12345678-1234-4234-8234-123456789abc" });
  assert.deepEqual(calls[0].EmailTags, [{ Name: "posta_job", Value: job.id }]);
  for (const invalid of [undefined, "", "not-uuid", "12345678-1234-1234-8234-123456789abc"]) {
    assert.throws(() => captureAttemptDelivery(job, invalid), /attempt identity unavailable/);
  }
});

test("adaptador SES recusa respostas sem identificador correlacionável após chamada", async () => {
  for (const response of [undefined, {}, { MessageId: 42 }, { MessageId: "" }, { MessageId: " " }, { MessageId: "id\nforjado" }, { MessageId: "x".repeat(201) }]) {
    let calls = 0;
    const adapter = createDeliveryCore(env, diagnostics("ses"), { sesClient: { async send() { calls++; return response; } } });
    await assert.rejects(adapter.send(job), /Invalid provider message id/);
    assert.equal(calls, 1);
    assert.equal(adapter.remaining(), 9);
  }
});

test("adaptador SMTP real constrói pedido completo usando apenas transporte sintético", async () => {
  const sent = [];
  const adapter = createDeliveryCore(env, diagnostics("smtp"), { transport: { async sendMail(message) { sent.push(message); return { accepted: [message.to], messageId: "synthetic-smtp" }; } } });
  assert.equal(await adapter.send({ ...job, mode: "smtp" }), "synthetic-smtp");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, job.email);
  assert.equal(sent[0].headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
});

test("adaptador SMTP exige confirmação apenas do destinatário solicitado", async () => {
  for (const result of [undefined, {}, { accepted: [] }, { accepted: ["other@example.invalid"] }, { accepted: [job.email, "other@example.invalid"] }, { accepted: [job.email], rejected: [job.email] }, { accepted: [job.email], rejected: "invalid" }]) {
    let calls = 0;
    const adapter = createDeliveryCore(env, diagnostics("smtp"), { transport: { async sendMail() { calls++; return result; } } });
    await assert.rejects(adapter.send({ ...job, mode: "smtp" }), /SMTP acceptance uncertain/);
    assert.equal(calls, 1);
  }
  const adapter = createDeliveryCore(env, diagnostics("smtp"), { transport: { async sendMail() { return { accepted: [{ address: job.email.toUpperCase() }], rejected: [], messageId: "accepted-id" }; } } });
  assert.equal(await adapter.send({ ...job, mode: "smtp" }), "accepted-id");
});

test("adaptador não cria cliente nem transporte de rede quando dependência está ausente", async () => {
  await assert.rejects(() => createDeliveryCore(env, diagnostics("ses")).send(job), /client unavailable/);
  await assert.rejects(() => createDeliveryCore(env, diagnostics("smtp")).send({ ...job, mode: "smtp" }), /transport unavailable/);
});
