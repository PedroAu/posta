// Isolated browser verification: in-memory database, loopback HTTP and no
// real delivery provider. Run with: node tests/approval-ui.e2e.mjs
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createPortProbe } from "node:net";
import { createServer as createVite } from "vite";
import react from "@vitejs/plugin-react";
import { chromium, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { createApp } from "../server/app.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from "../server/migrations/0005-campaign-schedule-intents.mjs";

const probe = createPortProbe();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const frontendPort = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const instance = createApp({ dbPath: ":memory:", env: { NODE_ENV: "test", APP_URL: `http://127.0.0.1:${frontendPort}`, DEMO_ENABLED: "false", REGISTRATION_ENABLED: "true", SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" } });
instance.store.db.exec(APPROVAL_SCHEMA_SQL + CAMPAIGN_SCHEDULE_SCHEMA_SQL);
const apiServer = instance.app.listen(0, "127.0.0.1");
await once(apiServer, "listening");
const apiOrigin = `http://127.0.0.1:${apiServer.address().port}`;
const vite = await createVite({ configFile: false, root: process.cwd(), plugins: [react()], logLevel: "silent", server: { port: frontendPort, strictPort: true, host: "127.0.0.1", proxy: { "/api": apiOrigin } } });
let browser;
try {
  await vite.listen();
  const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const post = (path, data) => page.request.post(path, { data, headers: { "X-Posta-Request": "1" } });
  const bounded = (promise) => Promise.race([promise, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("Interceptação excedeu 10 segundos")), 10000); timer.unref(); })]);
  assert.equal((await post("/api/auth/register", { name: "Operador", company: "Empresa", email: "owner@example.invalid", password: "senha-segura-12345" })).status(), 201);
  assert.equal((await page.request.put("/api/settings", { headers: { "X-Posta-Request": "1" }, data: { company: "Empresa", address: "Rua Exemplo 123", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid" } })).status(), 200);
  assert.equal((await post("/api/contacts", { name: "Pessoa", email: "pessoa@example.invalid", tag: "Cursos", consent: true })).status(), 201);
  const created = await post("/api/campaigns", { name: "Campanha de revisão", subject: "Assunto original", preheader: "Prévia", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid", segment: "Cursos", blocks: [{ id: "b1", type: "text", content: "Conteúdo congelado", url: "", color: "#45354d" }] });
  assert.equal(created.status(), 201);
  const campaign = await created.json();
  const other = await post("/api/campaigns", { name: "Outra campanha", subject: "Outro assunto", preheader: "", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid", segment: "Cursos", blocks: [{ id: "b2", type: "text", content: "Outro conteúdo", url: "", color: "#45354d" }] });
  assert.equal(other.status(), 201);
  await page.goto("/#campaigns");
  await page.locator(".campaign-name").filter({ hasText: "Campanha de revisão" }).click();
  await page.getByRole("button", { name: "Revisão e teste" }).click();
  await page.getByLabel("Finalidade da campanha").fill("Divulgação de cursos autorizada");
  await page.getByLabel("Início da janela").fill("2026-01-01T09:30");
  await page.getByLabel("Fim da janela").fill("2099-01-01T09:30");
  await page.getByLabel("Offset da janela").fill("inválido");
  await page.getByRole("button", { name: "Criar revisão" }).click();
  await expect(page.getByRole("alert")).toContainText("offset explícito");
  assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM campaign_revisions").get().n, 0);
  await page.getByLabel("Offset da janela").fill("-03:00");
  // Hold a real backend response while changing each field. Even a change
  // delivered before the disabled state renders must fence the old response.
  for (const [label, changed, original] of [
    ["Finalidade da campanha", "Finalidade durante espera", "Divulgação de cursos autorizada"],
    ["Início da janela", "2026-02-01T09:30", "2026-01-01T09:30"],
    ["Fim da janela", "2098-01-01T09:30", "2099-01-01T09:30"],
    ["Offset da janela", "-02:00", "-03:00"],
  ]) {
    let release, captured;
    const blocked = new Promise((resolve) => { release = resolve; });
    const seen = new Promise((resolve) => { captured = resolve; });
    const routeHandler = async (route) => {
      const response = await route.fetch();
      captured();
      await bounded(blocked);
      await route.fulfill({ response });
    };
    await page.route(`**/api/campaigns/${campaign.id}/revisions`, routeHandler, { times: 1 });
    await page.getByRole("button", { name: "Criar revisão" }).click();
    await bounded(seen);
    for (const field of ["Finalidade da campanha", "Início da janela", "Fim da janela", "Offset da janela", "Identificador da revisão"]) await expect(page.getByLabel(field)).toBeDisabled();
    // Simulate a change queued just before React applied the disabled state.
    await page.getByLabel(label).evaluate((element) => { element.disabled = false; });
    await page.getByLabel(label).fill(changed);
    release();
    await expect(page.getByRole("button", { name: "Criar revisão" })).toBeEnabled();
    await expect(page.getByRole("heading", { name: "Revisão registrada" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Aprovar revisão" })).toHaveCount(0);
    await page.getByLabel(label).fill(original);
  }
  await page.getByRole("button", { name: "Criar revisão" }).click();
  await expect(page.getByRole("heading", { name: "Revisão registrada" })).toBeVisible();
  await expect(page.getByText("2026-01-01T12:30:00.000Z até 2099-01-01T12:30:00.000Z (fim exclusivo)")).toBeVisible();
  await expect(page.getByText("Conteúdo congelado", { exact: false }).last()).toBeVisible();
  await expect(page.locator(".approval-panel").getByText("Rua Exemplo 123", { exact: true })).toBeVisible();
  // Move only the backend clock: focus revalidation must show the server's
  // state, and failed checks cannot leave approval enabled.
  const systemNow = Date.now;
  try {
    Date.now = () => new Error().stack.includes("inspectCampaignApproval") ? Date.parse("2100-01-01T00:00:00Z") : systemNow();
    // No focus event: the bounded periodic check must notice expiration.
    await expect(page.getByText(/A janela desta revisão expirou/)).toBeVisible({ timeout: 35000 });
    await expect(page.getByRole("button", { name: "Aprovar revisão" })).toBeDisabled();
    Date.now = () => new Error().stack.includes("inspectCampaignApproval") ? Date.parse("2025-01-01T00:00:00Z") : systemNow();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByText(/janela ainda não iniciada/)).toBeVisible();
    Date.now = systemNow;
    await page.route(`**/api/campaigns/${campaign.id}/revisions/*`, async (route) => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"indisponível"}' }), { times: 1 });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByText(/Não foi possível confirmar a janela/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Aprovar revisão" })).toBeDisabled();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByText(/Não foi possível confirmar a janela/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Aprovar revisão" })).toBeEnabled();
    // Two separately mounted panels keep their own timers and cancellation.
    const secondPage = await context.newPage();
    try {
      await secondPage.goto("/#campaigns");
      await secondPage.locator(".campaign-name").filter({ hasText: "Campanha de revisão" }).click();
      await secondPage.getByRole("button", { name: "Revisão e teste" }).click();
      await secondPage.getByLabel("Identificador da revisão").fill(await page.getByLabel("Identificador da revisão").inputValue());
      await secondPage.getByRole("button", { name: "Consultar revisão" }).click();
      await expect(secondPage.getByRole("heading", { name: "Revisão registrada" })).toBeVisible();
    } finally { await secondPage.close(); }
    Date.now = () => new Error().stack.includes("inspectCampaignApproval") ? Date.parse("2100-01-01T00:00:00Z") : systemNow();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByText(/A janela desta revisão expirou/)).toBeVisible();
    Date.now = systemNow;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByRole("button", { name: "Aprovar revisão" })).toBeEnabled();
  } finally { Date.now = systemNow; }
  // An in-flight inspection must not update a different campaign after the
  // old composer has unmounted, even when its response arrives last.
  let releaseLookup, lookupCaptured;
  const lookupBlocked = new Promise((resolve) => { releaseLookup = resolve; });
  const lookupSeen = new Promise((resolve) => { lookupCaptured = resolve; });
  await page.route(`**/api/campaigns/${campaign.id}/revisions/*`, async (route) => {
    const response = await route.fetch(); lookupCaptured(); await bounded(lookupBlocked); await route.fulfill({ response });
  }, { times: 1 });
  await page.getByRole("button", { name: "Consultar revisão" }).click();
  await bounded(lookupSeen);
  await page.getByRole("button", { name: "Voltar às campanhas" }).click();
  await page.locator(".campaign-name").filter({ hasText: "Outra campanha" }).click();
  await page.getByRole("button", { name: "Revisão e teste" }).click();
  releaseLookup();
  await expect(page.getByRole("heading", { name: "Revisão registrada" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Aprovar revisão" })).toHaveCount(0);
  await page.getByRole("button", { name: "Voltar às campanhas" }).click();
  await page.locator(".campaign-name").filter({ hasText: "Campanha de revisão" }).click();
  await page.getByRole("button", { name: "Revisão e teste" }).click();
  await expect(page.getByRole("heading", { name: "Revisão registrada" })).toBeVisible();
  await page.getByRole("button", { name: "Ver elegíveis" }).click();
  await expect(page.getByText("pessoa@example.invalid", { exact: true })).toBeVisible();
  await page.getByLabel("Início da janela").fill("2026-01-01T09:30");
  await page.getByLabel("Fim da janela").fill("2099-01-01T09:30");
  await page.getByLabel("Offset da janela").fill("-03:00");
  await page.getByLabel("Finalidade da campanha").fill("Outra finalidade");
  await expect(page.getByRole("button", { name: "Aprovar revisão" })).toBeDisabled();
  await expect(page.getByText(/Os campos de finalidade ou janela foram alterados/)).toBeVisible();
  await page.getByRole("button", { name: "Criar revisão" }).click();
  await expect(page.getByText("Outra finalidade", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Aprovar revisão" }).click();
  await expect(page.getByText("Revisão aprovada.", { exact: true })).toBeVisible();
  const revision = await page.getByLabel("Identificador da revisão").inputValue();
  assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM campaign_approvals").get().n, 1);
  assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, 0);
  await page.locator(".composer-steps").getByRole("button", { name: "Configurações", exact: true }).click();
  await page.getByLabel("Assunto", { exact: true }).fill("Assunto alterado");
  await page.getByRole("button", { name: "Revisão e teste" }).click();
  await expect(page.getByText(/Revisão ou aprovação invalidada/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Aprovar revisão" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Enviar de verdade" })).toBeDisabled();
  const inspected = await (await page.request.get(`/api/campaigns/${campaign.id}/revisions/${revision}`)).json();
  assert.equal(inspected.current, false);
  assert.equal(inspected.content.subject, "Assunto original");
  const accessibility = await new AxeBuilder({ page }).include(".approval-panel").analyze();
  assert.deepEqual(accessibility.violations, []);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  console.log("approval-ui: revisão, aprovação, invalidação, acessibilidade e viewport aprovados; 0 jobs");
  await context.close();
} finally {
  await browser?.close();
  await vite.close();
  await new Promise((resolve) => apiServer.close(resolve));
  instance.store.db.close();
}
