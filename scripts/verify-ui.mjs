import { chromium } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("docs/evidence", { recursive: true });
const browser = await chromium.launch(),
  context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  }),
  page = await context.newPage(),
  results = [];
const consoleErrors = [];
page.on("pageerror", (error) => consoleErrors.push(error.message));
try {
  await page.goto("http://127.0.0.1:4310");
  await page.getByRole("heading", { name: "Olá, Pedro ☀" }).waitFor();
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    for (const [name, label] of [
      ["dashboard", "Visão geral"],
      ["campaigns", "Campanhas"],
      ["contacts", "Contatos"],
      ["segments", "Segmentos"],
      ["templates", "Modelos de email"],
      ["automations", "Automações"],
      ["reports", "Relatórios"],
      ["settings", "Configurações"],
    ]) {
      if (viewport.width < 760)
        await page.getByRole("button", { name: "Abrir menu" }).click();
      (await page
        .getByRole("navigation", { name: "Menu principal" })
        .getByRole("button", {
          name: name === "campaigns" ? /^Campanhas/ : label,
          exact: name !== "campaigns",
        })
        .count())
        ? await page
            .getByRole("navigation", { name: "Menu principal" })
            .getByRole("button", {
              name: name === "campaigns" ? /^Campanhas/ : label,
              exact: name !== "campaigns",
            })
            .click()
        : await page
            .locator(".sidebar")
            .getByRole("button", { name: label, exact: true })
            .click();
      await page.evaluate(() => {
        window.scrollTo(0, 0);
        if (document.activeElement instanceof HTMLElement)
          document.activeElement.blur();
      });
      await page.screenshot({
        path: `docs/evidence/${name}-${viewport.width}.png`,
        fullPage: true,
      });
      const audit = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
        .analyze();
      results.push({
        page: name,
        viewport: `${viewport.width}x${viewport.height}`,
        overflow: await page.evaluate(
          () => document.documentElement.scrollWidth > innerWidth,
        ),
        violations: audit.violations.map((v) => ({
          id: v.id,
          nodes: v.nodes.map((n) => ({
            target: n.target,
            message: n.failureSummary,
          })),
        })),
      });
    }
    if (viewport.width < 760)
      await page.getByRole("button", { name: "Abrir menu" }).click();
    await page
      .locator(".sidebar")
      .getByRole("button", { name: "Visão geral", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Nova campanha", exact: true })
      .click();
    await page.getByLabel("Nome da campanha").fill("Uma nova boa ideia");
    await page
      .getByLabel("Assunto", { exact: true })
      .fill("Veja o que preparamos para você");
    await page.getByRole("button", { name: "Criar conteúdo" }).click();
    await page.evaluate(() => {
      window.scrollTo(0, 0);
      if (document.activeElement instanceof HTMLElement)
        document.activeElement.blur();
    });
    await page.screenshot({
      path: `docs/evidence/editor-${viewport.width}.png`,
      fullPage: true,
    });
    const editorAudit = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    results.push({
      page: "editor",
      viewport: `${viewport.width}x${viewport.height}`,
      overflow: await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
      violations: editorAudit.violations.map((v) => ({
        id: v.id,
        nodes: v.nodes.map((n) => ({
          target: n.target,
          message: n.failureSummary,
        })),
      })),
    });
    await page.getByRole("button", { name: "Revisar campanha" }).click();
    await page.evaluate(() => {
      window.scrollTo(0, 0);
      if (document.activeElement instanceof HTMLElement)
        document.activeElement.blur();
    });
    await page.screenshot({
      path: `docs/evidence/review-${viewport.width}.png`,
      fullPage: true,
    });
    const reviewAudit = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    results.push({
      page: "review",
      viewport: `${viewport.width}x${viewport.height}`,
      overflow: await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
      violations: reviewAudit.violations.map((v) => ({
        id: v.id,
        nodes: v.nodes.map((n) => ({
          target: n.target,
          message: n.failureSummary,
        })),
      })),
    });
    await page.getByRole("button", { name: "Voltar às campanhas" }).click();
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page
    .locator(".sidebar")
    .getByRole("button", { name: "Sair da conta", exact: true })
    .click();
  await page.getByRole("heading", { name: "Bom ter você por aqui." }).waitFor();
  await page.screenshot({ path: "docs/evidence/auth-desktop.png" });
  const auth = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  results.push({
    page: "auth",
    viewport: "1440x900",
    violations: auth.violations.map((v) => ({
      id: v.id,
      nodes: v.nodes.map((n) => ({
        target: n.target,
        message: n.failureSummary,
      })),
    })),
  });
  writeFileSync(
    "docs/evidence/accessibility-pages.json",
    JSON.stringify({ consoleErrors, results }, null, 2),
  );
  const failed = results.filter((r) => r.violations.length || r.overflow);
  console.log(
    JSON.stringify({ screens: results.length, consoleErrors, failed }, null, 2),
  );
  if (failed.length || consoleErrors.length) process.exitCode = 1;
} finally {
  await browser.close();
}
