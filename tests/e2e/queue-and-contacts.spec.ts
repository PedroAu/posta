import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

test("campaign queue can pause, resume existing jobs and cancel from the panel", async ({
  page,
}, testInfo) => {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Olá, Pedro ☀" }),
  ).toBeVisible();
  const state = await (await page.request.get("/api/state")).json();
  const csv =
    "nome,email,tag\n" +
    Array.from(
      { length: 100 },
      (_, i) => `Pessoa QA ${i},qa-${i}@example.invalid,QA fila`,
    ).join("\n");
  expect(
    (
      await page.request.post("/api/contacts/import", {
        headers: { "X-Posta-Request": "1" },
        data: { csv, consent: true },
      })
    ).ok(),
  ).toBeTruthy();
  const created = await page.request.post("/api/campaigns", {
    headers: { "X-Posta-Request": "1" },
    data: {
      name: "Fila E2E controlada",
      subject: "Simulação sem envio",
      ...state.settings,
      segment: "QA fila",
      blocks: [{ id: "heading", type: "heading", content: "Olá, {{nome}}" }],
    },
  });
  const campaign = await created.json();
  expect(created.status()).toBe(201);
  expect(
    (
      await page.request.post(`/api/campaigns/${campaign.id}/simulate`, {
        headers: { "X-Posta-Request": "1" },
        data: {},
      })
    ).ok(),
  ).toBeTruthy();
  expect(
    (
      await page.request.post(`/api/campaigns/${campaign.id}/pause`, {
        headers: { "X-Posta-Request": "1" },
        data: {},
      })
    ).ok(),
  ).toBeTruthy();
  await page.goto("/#campaigns");
  await page.reload();
  const row = page.getByRole("row").filter({ hasText: campaign.name });
  await expect(row).toContainText("Pausada");
  await row.locator(".campaign-name").click();
  const dialog = page.getByRole("dialog");
  await page.screenshot({
    path: testInfo.outputPath("queue-controls-desktop.png"),
    fullPage: false,
  });
  await expect(
    dialog.getByRole("region", { name: "Controle da fila" }),
  ).toBeVisible();
  await dialog
    .getByRole("button", { name: "Retomar pendentes", exact: true })
    .click();
  await dialog.getByLabel("Confirme o nome da campanha").fill(campaign.name);
  await dialog
    .getByRole("button", { name: "Confirmar retomada", exact: true })
    .click();
  await expect(dialog.locator(".badge").first()).toHaveText("Na fila");
  await dialog
    .getByRole("button", { name: "Pausar fila", exact: true })
    .click();
  await expect(dialog.locator(".badge").first()).toHaveText("Pausada");
  await dialog
    .getByRole("button", { name: "Cancelar campanha", exact: true })
    .click();
  await dialog.getByLabel("Confirme o nome da campanha").fill(campaign.name);
  await dialog
    .getByRole("button", { name: "Confirmar cancelamento", exact: true })
    .click();
  await expect(dialog.locator(".badge").first()).toHaveText("Cancelada");
  await expect(
    dialog.getByRole("button", { name: "Retomar pendentes", exact: true }),
  ).toHaveCount(0);
  const after = await (await page.request.get("/api/state")).json();
  const stats = after.deliveryStats.filter(
    (s: { campaign: string }) => s.campaign === campaign.id,
  );
  expect(
    stats.reduce((n: number, s: { count: number }) => n + s.count, 0),
  ).toBe(100);
  expect(
    stats.some((s: { status: string }) => s.status === "cancelled"),
  ).toBeTruthy();
  expect(
    stats.some((s: { status: string }) =>
      ["accepted", "failed"].includes(s.status),
    ),
  ).toBeFalsy();
});

test("editing contact name/tag and applying tags to filtered contacts preserves cancellation", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Olá, Pedro ☀" }),
  ).toBeVisible();
  const state = await (await page.request.get("/api/state")).json();
  const cancelled = state.contacts.find(
    (c: { status: string }) => c.status === "unsubscribed",
  );
  await page.goto("/#contacts");
  await page
    .getByRole("button", { name: `Detalhes de ${cancelled.name}`, exact: true })
    .click();
  await page
    .getByRole("button", { name: "Editar nome e tag", exact: true })
    .click();
  await page
    .getByLabel("Nome do contato", { exact: true })
    .fill("Nome corrigido QA");
  await page.getByLabel("Tag do contato", { exact: true }).fill("QA editado");
  await page
    .getByRole("button", { name: "Salvar alterações", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toContainText("Cancelado");
  await expect(page.getByRole("dialog")).toContainText("QA editado");
  await page.getByRole("button", { name: "Fechar", exact: true }).click();
  await page.getByLabel("Buscar contatos").fill("QA editado");
  await page
    .getByRole("button", {
      name: "Selecionar filtrados (até 1.000)",
      exact: true,
    })
    .click();
  await page
    .getByRole("button", { name: "Alterar tag dos selecionados", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await page.getByLabel("Nova tag dos selecionados").fill("QA lote");
  await page.getByRole("button", { name: "Aplicar tag", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByLabel("Buscar contatos").fill("QA lote");
  const row = page.getByRole("row").filter({ hasText: "Nome corrigido QA" });
  await expect(row).toContainText("Cancelado");
  await expect(row).toContainText("QA lote");
  await page.reload();
  await page.getByLabel("Buscar contatos").fill("QA lote");
  await expect(
    page.getByRole("row").filter({ hasText: "Nome corrigido QA" }),
  ).toContainText("Cancelado");
});

test("contact editing and bulk tag selection remain accessible on mobile", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#contacts");
  await expect(
    page.getByRole("heading", { name: "Seu público", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Detalhes de Ana Martins", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Editar nome e tag", exact: true })
    .click();
  expect(
    (
      await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
        .analyze()
    ).violations,
  ).toEqual([]);
  await page.screenshot({
    path: testInfo.outputPath("contact-edit-mobile.png"),
    fullPage: false,
  });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page
    .getByRole("button", {
      name: "Selecionar filtrados (até 1.000)",
      exact: true,
    })
    .click();
  await page
    .getByRole("button", { name: "Alterar tag dos selecionados", exact: true })
    .click();
  expect(
    (
      await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
        .analyze()
    ).violations,
  ).toEqual([]);
  await page.screenshot({
    path: testInfo.outputPath("contact-tags-mobile.png"),
    fullPage: false,
  });
});
