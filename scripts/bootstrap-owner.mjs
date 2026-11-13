// Local-only, isolated owner registration. No worker or external email sends.
import express from "express";
import { chmodSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../server/app.mjs";

const directory = resolve("data/bootstrap");
mkdirSync(directory, { recursive: true, mode: 0o700 });
chmodSync(directory, 0o700);
const database = resolve(directory, "posta-owner.sqlite");
const { app } = createApp({
  dbPath: database,
  env: {
    NODE_ENV: "development",
    APP_URL: "http://127.0.0.1:4312",
    DEMO_ENABLED: "false",
    REGISTRATION_ENABLED: "true",
    SEND_ENABLED: "false",
    EMAIL_PROVIDER: "ses",
  },
});
chmodSync(database, 0o600);
for (const suffix of ["-wal", "-shm"]) {
  try { chmodSync(database + suffix, 0o600); } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
// Close this local process after registration; public production disables signup.
app.use(express.static(resolve("dist")));
app.get(/.*/, (_req, res) => res.sendFile(resolve("dist/index.html")));
app.listen(4312, "127.0.0.1", () => {
  console.log("Owner registration: http://127.0.0.1:4312; isolated database, no worker.");
});
