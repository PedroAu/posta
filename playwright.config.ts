import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 45000,
  use: {
    baseURL: "http://127.0.0.1:4310",
    headless: true,
    viewport: { width: 1440, height: 900 },
  },
  reporter: "list",
});
