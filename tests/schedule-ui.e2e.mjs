// Real API and browser against an isolated in-memory database; no provider calls.
// Run: node tests/schedule-ui.e2e.mjs
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer as createPortProbe } from "node:net";
import { createServer as createVite } from "vite";
import react from "@vitejs/plugin-react";
import { chromium, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { createApp } from "../server/app.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from "../server/migrations/0005-campaign-schedule-intents.mjs";
import { SCHEDULE_OPERATIONS_SCHEMA_SQL } from "../server/migrations/0006-schedule-operation-reconciliation.mjs";

const probe = createPortProbe();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const frontendPort = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const instance = createApp({ dbPath: ":memory:", env: { NODE_ENV: "test", APP_URL: `http://127.0.0.1:${frontendPort}`, DEMO_ENABLED: "false", REGISTRATION_ENABLED: "true", SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" } });
instance.store.db.exec(APPROVAL_SCHEMA_SQL + CAMPAIGN_SCHEDULE_SCHEMA_SQL + SCHEDULE_OPERATIONS_SCHEMA_SQL);
const apiServer = instance.app.listen(0, "127.0.0.1");
await once(apiServer, "listening");
const apiOrigin = `http://127.0.0.1:${apiServer.address().port}`;
const vite = await createVite({ configFile: false, root: process.cwd(), plugins: [react()], logLevel: "silent", server: { port: frontendPort, strictPort: true, host: "127.0.0.1", proxy: { "/api": apiOrigin } } });
let browser;
try {
  await vite.listen();
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ baseURL: `http://127.0.0.1:${frontendPort}`, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const post = (path, data) => page.request.post(path, { data, headers: { "X-Posta-Request": "1" } });
  assert.equal((await post("/api/auth/register", { name: "Operador", company: "Empresa", email: "owner@example.invalid", password: "senha-segura-12345" })).status(), 201);
  assert.equal((await page.request.put("/api/settings", { headers: { "X-Posta-Request": "1" }, data: { company: "Empresa", address: "Rua Exemplo 123", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid" } })).status(), 200);
  assert.equal((await post("/api/contacts", { name: "Pessoa", email: "pessoa@example.invalid", tag: "Cursos", consent: true })).status(), 201);
  const response = await post("/api/campaigns", { name: "Campanha agendada", subject: "Convite", preheader: "", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid", segment: "Cursos", blocks: [{ id: "b1", type: "text", content: "Conteúdo", url: "", color: "#45354d" }] });
  assert.equal(response.status(), 201);
  const campaign = await response.json();
  const now = Date.now();
  const start = new Date(now - 3600000).toISOString();
  const end = new Date(now + 3 * 86400000).toISOString();
  const due = new Date(now + 86400000).toISOString().slice(0, 16);
  const review = await post(`/api/campaigns/${campaign.id}/revisions`, { purpose: "Cursos", windowStart: start, windowEnd: end });
  assert.equal(review.status(), 201);
  const revision = await review.json();
  assert.equal((await post(`/api/campaigns/${campaign.id}/revisions/${revision.id}/approve`, {})).status(), 200);
  await page.goto("/#campaigns");
  await page.locator(".campaign-name").filter({ hasText: "Campanha agendada" }).click();
  await page.getByRole("button", { name: "Revisão e teste" }).click();
  await page.getByLabel("Identificador da revisão").fill(revision.id);
  await page.getByRole("button", { name: "Consultar revisão" }).click();
  await expect(page.getByText("Revisão aprovada", { exact: false })).toBeVisible();
  await expect(page.getByText(revision.id, { exact: true }).last()).toBeVisible();
  await expect(page.getByText("Público elegível na revisão")).toBeVisible();
  await page.getByLabel("Data e horário do envio pretendido").fill(due);
  await page.getByLabel("Offset do envio pretendido").fill("invalido");
  await expect(page.getByText("Horário pretendido em UTC:", { exact: false })).toHaveCount(0);
  await page.getByRole("button", { name: "Registrar intenção de agendamento" }).click();
  await expect(page.getByRole("alert")).toContainText("offset explícito");
  assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM campaign_schedule_intents").get().n, 0);
  await page.getByLabel("Offset do envio pretendido").fill("-03:00");
  await expect(page.getByText("Horário pretendido em UTC:", { exact: false })).toContainText(new Date(Date.parse(`${due}:00-03:00`)).toISOString());
  await page.getByLabel("Offset do envio pretendido").fill("Z");
  await expect(page.getByText("Horário pretendido em UTC:", { exact: false })).toContainText(`${due}:00.000Z`);
  await expect(page.getByText("Horário pretendido em UTC:", { exact: false })).toContainText("Prévia local; o servidor valida");
  await page.getByLabel("Provedor pretendido").selectOption("ses");
  await page.getByRole("button", { name: "Registrar intenção de agendamento" }).click();
  await expect(page.getByText("Intenção registrada. Consulte o estado atual abaixo.")).toBeVisible();
  await expect(page.getByText("Aguardando liberação de segurança", { exact: true })).toBeVisible();
  await expect(page.getByText(/Horário em UTC:/)).toContainText("Offset informado: Z");
  assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, 0);
  // A repeated request is idempotent and cannot create another intent or job.
  await page.getByRole("button", { name: "Registrar intenção de agendamento" }).click();
  await expect(page.getByText("Intenção registrada. Consulte o estado atual abaixo.")).toBeVisible();
  assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM campaign_schedule_intents").get().n, 1);
  // POST held before reaching the server: a matching old intent is not proof
  // that this new request cannot still execute.
  await page.evaluate(() => {
    const original = window.fetch; window.originalScheduleFetch = original;
    window.fetch = (input, init) => String(input).includes("/schedule-operations/") && !String(input).endsWith("/close") && init?.method === "POST"
      ? new Promise((resolve) => { window.releaseStaleScheduleResponse = () => original(input, { ...init, signal: undefined }).then(resolve); }) : original(input, init);
  });
  await page.getByRole("button", { name: "Registrar intenção de agendamento" }).click();
  await expect(page.getByRole("alert")).toContainText("Resultado desconhecido", { timeout: 11000 });
  await expect(page.getByText("Resultado da operação ainda não confirmado.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancelar intenção" })).toBeDisabled();
  await page.getByRole("button", { name: "Reconciliar operação" }).click();
  await expect(page.getByText("Tentativa encerrada com segurança", { exact: false })).toBeVisible();
  assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM campaign_schedule_operations WHERE state='closed'").get().n, 1);
  await page.evaluate(async () => { await window.releaseStaleScheduleResponse(); window.fetch = window.originalScheduleFetch; });
  assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM campaign_schedule_intents").get().n, 1);
  assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM campaign_schedule_audit WHERE action='create'").get().n, 1);
  assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM campaign_schedule_operations WHERE state='closed'").get().n, 1);
  // A separate tab sees a pending marker across reloads and can reconcile it.
  await page.evaluate(() => {
    const original = window.fetch; window.originalScheduleFetch = original;
    window.fetch = (input, init) => String(input).includes("/schedule-operations/") && !String(input).endsWith("/close") && init?.method === "POST"
      ? original(input, init).then(() => new Promise(() => {})) : original(input, init);
  });
  await page.getByRole("button", { name: "Cancelar intenção" }).click();
  await expect(page.getByRole("alert")).toContainText("Resultado desconhecido", { timeout: 11000 });
  const secondTab = await context.newPage();
  await secondTab.goto("/#campaigns");
  await secondTab.locator(".campaign-name").filter({ hasText: "Campanha agendada" }).click();
  await secondTab.getByRole("button", { name: "Revisão e teste" }).click();
  await expect(secondTab.getByText("Resultado da operação ainda não confirmado.", { exact: false })).toBeVisible();
  await page.reload();
  await page.locator(".campaign-name").filter({ hasText: "Campanha agendada" }).click();
  await page.getByRole("button", { name: "Revisão e teste" }).click();
  await expect(page.getByText("Resultado da operação ainda não confirmado.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Registrar intenção de agendamento" })).toBeDisabled();
  // An operation receipt alone is not proof that its current intent is
  // cancelled. Simulate a contradictory subsequent read, then reconcile it.
  await secondTab.evaluate(() => {
    const original = window.fetch; window.originalScheduleFetch = original;
    window.fetch = async (input, init) => {
      const response = await original(input, init);
      if (String(input).endsWith("/schedule-intents") && (!init?.method || init.method === "GET") && response.ok) {
        const items = await response.json();
        return new Response(JSON.stringify(items.map(item => ({ ...item, status: "materialized" }))), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return response;
    };
  });
  await secondTab.getByRole("button", { name: "Reconciliar operação" }).click();
  await expect(secondTab.getByRole("alert")).toContainText("Resultado desconhecido");
  await expect(secondTab.getByText("Cancelamento concluído. Consulte o estado atual abaixo.")).toHaveCount(0);
  await expect(secondTab.getByText("Resultado da operação ainda não confirmado.", { exact: false })).toBeVisible();
  await secondTab.evaluate(() => { window.fetch = window.originalScheduleFetch; });
  await secondTab.getByRole("button", { name: "Reconciliar operação" }).click();
  await expect(secondTab.getByText("Cancelamento concluído. Consulte o estado atual abaixo.")).toBeVisible();
  await expect(page.getByText("Resultado da operação ainda não confirmado.", { exact: false })).toHaveCount(0);
  await secondTab.close();
  assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM campaign_schedule_audit WHERE action='cancel'").get().n, 1);
  // An unrelated tenant's marker must not block this tenant's campaign.
  await page.evaluate((id) => localStorage.setItem(`posta.schedule.uncertain.v1:outro-tenant:${encodeURIComponent(id)}`, "fixture"), campaign.id);
  await page.reload();
  await page.locator(".campaign-name").filter({ hasText: "Campanha agendada" }).click();
  await page.getByRole("button", { name: "Revisão e teste" }).click();
  await expect(page.getByText("Cancelada", { exact: true })).toBeVisible();
  assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM campaign_schedule_audit WHERE action='cancel'").get().n, 1);
  await page.reload();
  await page.locator(".campaign-name").filter({ hasText: "Campanha agendada" }).click();
  await page.getByRole("button", { name: "Revisão e teste" }).click();
  await page.getByLabel("Identificador da revisão").fill(revision.id);
  await page.getByRole("button", { name: "Consultar revisão" }).click();
  await expect(page.getByText("Revisão aprovada", { exact: false })).toBeVisible();
  await page.getByLabel("Data e horário do envio pretendido").fill(due);
  await page.getByLabel("Offset do envio pretendido").fill("Z");
  await page.getByRole("button", { name: "Registrar intenção de agendamento" }).click();
  await expect(page.getByText("Aguardando liberação de segurança", { exact: true })).toBeVisible();
  await page.evaluate(() => {
    const original = window.fetch;
    Object.assign(window, { originalScheduleFetch: original });
    window.fetch = (input, init) => String(input).endsWith("/schedule-intents") && (!init?.method || init.method === "GET")
      ? new Promise(() => {}) : original(input, init);
    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.getByText("Verificando estado das intenções e aprovações…")).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancelar intenção" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Registrar intenção de agendamento" })).toBeDisabled();
  await expect(page.getByRole("alert")).toContainText("podem estar desatualizados", { timeout: 11000 });
  await expect(page.getByRole("button", { name: "Cancelar intenção" })).toBeDisabled();
  assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM campaign_schedule_audit WHERE action='cancel'").get().n, 1);
  await page.evaluate(() => {
    window.fetch = window.originalScheduleFetch;
    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.getByRole("button", { name: "Cancelar intenção" })).toBeEnabled();
  // An earlier recorded attempt must remain visible even if its intention was
  // cancelled; simulate the API projection independently of provider calls.
  const attemptListUrl = `**/api/campaigns/${campaign.id}/schedule-intents`;
  await page.route(attemptListUrl, async route => {
    const response = await route.fetch();
    const items = await response.json();
    await route.fulfill({ response, json:items.map(item => ({ ...item, campaignAttemptState:'recorded' })) });
  });
  await page.getByRole("button", { name: "Atualizar intenções" }).click();
  await expect(page.getByText("Existe uma tentativa anterior registrada", { exact:false })).toBeVisible();
  await page.unroute(attemptListUrl);
  await page.getByRole("button", { name: "Atualizar intenções" }).click();
  await expect(page.getByText("Existe uma tentativa anterior registrada", { exact:false })).toHaveCount(0);
  const otherSession = await browser.newContext({ baseURL: `http://127.0.0.1:${frontendPort}` });
  assert.equal((await otherSession.request.post("/api/auth/login", { headers: { "X-Posta-Request": "1" }, data: { email: "owner@example.invalid", password: "senha-segura-12345" } })).status(), 200);
  assert.equal((await otherSession.request.put(`/api/campaigns/${campaign.id}`, { headers: { "X-Posta-Request": "1" }, data: { ...campaign, subject: "Assunto alterado" } })).status(), 200);
  // Another session invalidated the revision; the timer updates the open panel
  // without clicking the refresh button.
  await expect(page.getByText("Aprovação invalidada").first()).toBeVisible({ timeout: 20000 });
  await otherSession.close();
  const listUrl = `**/api/campaigns/${campaign.id}/schedule-intents`;
  await page.route(listUrl, async (route) => {
    if (route.request().method() === "GET") await route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"indisponível"}' });
    else await route.continue();
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("alert")).toContainText("podem estar desatualizados");
  await expect(page.getByText("Aprovação não confirmada").first()).toBeVisible();
  await expect(page.getByText("Aguardando liberação de segurança", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancelar intenção" })).toBeDisabled();
  await page.unroute(listUrl);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByText("Aprovação invalidada").first()).toBeVisible();
  assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, 0);
  // Simulate corrupted history only in the isolated fixture and ensure the UI
  // reports uncertainty instead of offering to cancel a suspect intention.
  instance.store.db.exec("DROP TRIGGER campaign_schedule_audit_no_delete; DELETE FROM campaign_schedule_audit WHERE action='create'");
  await page.getByRole("button", { name: "Atualizar intenções" }).click();
  await expect(page.getByText("Histórico inconsistente: reconciliação necessária").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancelar intenção" })).toHaveCount(0);
  const accessibility = await new AxeBuilder({ page }).include(".review-grid").analyze();
  assert.deepEqual(accessibility.violations, []);
  // The create response is held after commit while a separate authenticated
  // session cancels that exact intention before the UI receives the response.
  const concurrent = await post("/api/campaigns", { name: "Concorrência", subject: "Convite", preheader: "", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid", segment: "Cursos", blocks: [{ id: "b1", type: "text", content: "Conteúdo", url: "", color: "#45354d" }] });
  assert.equal(concurrent.status(), 201);
  const concurrentCampaign = await concurrent.json();
  const concurrentReview = await post(`/api/campaigns/${concurrentCampaign.id}/revisions`, { purpose: "Cursos", windowStart: start, windowEnd: end });
  assert.equal(concurrentReview.status(), 201);
  const concurrentRevision = await concurrentReview.json();
  assert.equal((await post(`/api/campaigns/${concurrentCampaign.id}/revisions/${concurrentRevision.id}/approve`, {})).status(), 200);
  await page.goto("/#campaigns");
  await page.reload();
  await page.locator(".campaign-name").filter({ hasText: "Concorrência" }).click();
  await page.getByRole("button", { name: "Revisão e teste" }).click();
  await page.getByLabel("Identificador da revisão").fill(concurrentRevision.id);
  await page.getByRole("button", { name: "Consultar revisão" }).click();
  await expect(page.getByText("Revisão aprovada", { exact: false })).toBeVisible();
  await page.getByLabel("Data e horário do envio pretendido").fill(due);
  await page.getByLabel("Offset do envio pretendido").fill("Z");
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = (input, init) => String(input).includes("/schedule-operations/") && init?.method === "POST"
      ? original(input, init).then(async (response) => { window.committedSchedule = await response.clone().json(); await new Promise((resolve) => { window.releaseCommittedSchedule = resolve; }); return response; })
      : original(input, init);
  });
  await page.getByRole("button", { name: "Registrar intenção de agendamento" }).click();
  await expect.poll(() => page.evaluate(() => window.committedSchedule?.state)).toBe("completed");
  const committed = await page.evaluate(() => window.committedSchedule);
  const concurrentSession = await browser.newContext({ baseURL: `http://127.0.0.1:${frontendPort}` });
  assert.equal((await concurrentSession.request.post("/api/auth/login", { headers: { "X-Posta-Request": "1" }, data: { email: "owner@example.invalid", password: "senha-segura-12345" } })).status(), 200);
  const cancellation = await concurrentSession.request.post(`/api/campaigns/${concurrentCampaign.id}/schedule-operations/${randomUUID()}`, { headers: { "X-Posta-Request": "1" }, data: { action: "cancel", intentId: committed.result.id } });
  assert.equal((await cancellation.json()).state, "completed");
  await page.evaluate(() => window.releaseCommittedSchedule());
  await expect(page.getByText("Criação concluída; na última consulta, esta intenção consta como cancelada.")).toBeVisible();
  await expect(page.getByText("Cancelada", { exact: true })).toBeVisible();
  assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM campaign_schedule_audit WHERE campaign=? AND action='cancel'").get(concurrentCampaign.id).n, 1);
  assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, 0);
  await concurrentSession.close();
  await context.close();
  process.stdout.write("Agendamento UI: revisão, intenção, duplicata, cancelamento, invalidação e acessibilidade passaram; 0 jobs.\n");
} finally {
  await browser?.close();
  await vite.close();
  await new Promise((resolve) => apiServer.close(resolve));
  instance.store.db.close();
}
