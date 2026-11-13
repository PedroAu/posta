import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
const evidenceDir =
  process.env.POSTA_E2E_EVIDENCE_DIR || "test-results/ui-evidence";
test("campaign composer persists content, saves template and generates local emails", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Olá, Pedro ☀" }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Nova campanha", exact: true })
    .click();
  await page.getByLabel("Nome da campanha").fill("Campanha E2E");
  await page
    .getByLabel("Assunto", { exact: true })
    .fill("Uma mensagem para você");
  await page.getByRole("button", { name: "Criar conteúdo" }).click();
  await page
    .getByLabel("Conteúdo", { exact: true })
    .fill("Título editado e persistente");
  await page
    .locator(".block-grid")
    .getByRole("button", { name: "Texto", exact: true })
    .click();
  await page
    .getByLabel("Conteúdo", { exact: true })
    .fill("Olá, {{nome}}! Conteúdo criado pelo teste de ponta a ponta.");
  await page.getByRole("button", { name: "Salvar como modelo" }).click();
  await page.getByLabel("Nome do modelo").fill("Modelo E2E");
  await page
    .getByRole("button", { name: "Salvar modelo", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Revisar campanha" }).click();
  await expect(
    page.getByRole("heading", { name: "Uma última olhada." }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Salvar teste local" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Prévia salva" })).toBeVisible();
  await page.screenshot({ path: `${evidenceDir}/success-preview.png` });
  await page
    .getByRole("button", { name: "Simular campanha", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Campanhas", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("row").filter({ hasText: "Campanha E2E" }),
  ).toContainText("Simulada", { timeout: 12000 });
  await page.getByRole("button", { name: /Caixa de teste/ }).click();
  await page
    .getByRole("button", { name: "Uma mensagem para você", exact: true })
    .first()
    .click();
  await expect(
    page
      .frameLocator("iframe")
      .getByRole("heading", { name: "Título editado e persistente" }),
  ).toBeVisible();
  await expect(
    page.frameLocator("iframe").getByText(/Conteúdo criado pelo teste/),
  ).toBeVisible();
  await page.screenshot({ path: `${evidenceDir}/inbox-desktop.png` });
});
test("contact CRUD, CSV import, segment membership and cancelation", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Contatos", exact: true }).click();
  await page.getByRole("button", { name: "Novo contato" }).click();
  await page.getByLabel("Nome", { exact: true }).fill("Pessoa do teste");
  await page.getByLabel("Email", { exact: true }).fill("e2e@example.com");
  await page.getByLabel("Tag", { exact: true }).fill("E2E");
  await page.getByLabel("Este contato autorizou").check();
  await page
    .getByRole("button", { name: "Adicionar contato", exact: true })
    .click();
  await expect(
    page.getByRole("button", {
      name: "Detalhes de Pessoa do teste",
      exact: true,
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Importar CSV" }).click();
  await page
    .getByLabel("Conteúdo do CSV")
    .fill(
      "nome,email,tag\nPessoa Duplicada,e2e@example.com,E2E\nNovo Importado,importado@example.com,E2E\nInválido,invalid,E2E",
    );
  await page.getByLabel("Todos os contatos deste arquivo").check();
  await page
    .getByRole("button", { name: "Importar contatos", exact: true })
    .click();
  await expect(page.getByText("1 importados · 1 duplicados")).toBeVisible();
  await expect(
    page.getByText("Linha 4: Email inválido. Confira o endereço nesta linha."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Fechar", exact: true }).click();
  await page.getByRole("button", { name: "Segmentos", exact: true }).click();
  await page
    .getByRole("button", { name: "Criar segmento", exact: true })
    .click();
  await page.getByLabel("Nome do segmento").fill("Público E2E");
  await page.getByLabel("Contatos com a tag").fill("E2E");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Criar segmento", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Público E2E" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Contatos", exact: true }).click();
  await page
    .getByRole("button", { name: "Detalhes de Pessoa do teste", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Cancelar inscrição", exact: true })
    .click();
  await expect(
    page.getByRole("row").filter({ hasText: "Pessoa do teste" }),
  ).toContainText("Cancelado");
});
test("journey creation and dry-run simulation", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Automações", exact: true }).click();
  await page.getByRole("button", { name: "Criar jornada" }).click();
  await page.getByLabel("Nome da jornada").fill("Jornada E2E");
  await page.getByLabel("Tag do público").fill("Newsletter");
  await page.getByRole("button", { name: "Salvar jornada" }).click();
  await page
    .locator(".automation-card")
    .filter({ hasText: "Jornada E2E" })
    .getByRole("button", { name: "Simular" })
    .click();
  await expect(page.getByText("Nenhum email foi enviado.")).toBeVisible();
});
test("new account starts empty and survives logout/login", async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("button", { name: "Sair da conta", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Criar uma conta", exact: true })
    .click();
  await page.getByLabel("Seu nome").fill("Marina");
  await page.getByLabel("Empresa", { exact: true }).fill("Empresa E2E");
  const email = `account-${Date.now()}@example.com`;
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Senha", { exact: true }).fill("minha-senha-longa-123");
  await page.getByRole("button", { name: "Criar conta", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Olá, Marina ☀" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Contatos", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Nenhum contato por aqui" }),
  ).toBeVisible();
  await page.screenshot({ path: `${evidenceDir}/empty-workspace.png` });
  await page
    .getByRole("button", { name: "Sair da conta", exact: true })
    .click();
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Senha", { exact: true }).fill("minha-senha-longa-123");
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Olá, Marina ☀" }),
  ).toBeVisible();
});
test("desktop and mobile render, keyboard focus and accessibility", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Olá, Pedro ☀" }),
  ).toBeVisible();
  for (const size of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(size);
    await page.screenshot({
      path: `${evidenceDir}/dashboard-${size.width}.png`,
      fullPage: true,
    });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    const result = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    expect(result.violations).toEqual([]);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("link", { name: "Pular para o conteúdo" }),
  ).toBeFocused();
});
test("loading, failed save, preserved content and retry feedback", async ({
  page,
}) => {
  await page.route("**/api/session", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await route.continue();
  });
  await page.goto("/");
  await expect(page.getByText("Preparando seu workspace…")).toBeVisible();
  await page.screenshot({ path: `${evidenceDir}/loading.png` });
  await page.getByRole("heading", { name: "Olá, Pedro ☀" }).waitFor();
  await page
    .getByRole("button", { name: "Nova campanha", exact: true })
    .click();
  await page.getByLabel("Nome da campanha").fill("Rascunho preservado");
  await page.getByLabel("Assunto", { exact: true }).fill("Assunto preservado");
  await page.route("**/api/campaigns", (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        error: "Falha de conexão simulada. Tente novamente.",
      }),
    }),
  );
  await page
    .getByRole("button", { name: "Salvar rascunho", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText(
    "Falha de conexão simulada",
  );
  await expect(page.getByLabel("Assunto", { exact: true })).toHaveValue(
    "Assunto preservado",
  );
  await page.screenshot({ path: `${evidenceDir}/error-preserved.png` });
  await page.unroute("**/api/campaigns");
  await page
    .getByRole("button", { name: "Salvar rascunho", exact: true })
    .click();
  await expect(page.getByRole("status")).toContainText("Rascunho salvo.");
  await expect(page.getByRole("alert")).toHaveCount(0);
});
