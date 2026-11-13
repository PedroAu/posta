#!/usr/bin/env node

import { createHash } from "node:crypto";
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "csv-parse/sync";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const projectDir = resolve(scriptDir, "..");
const campaignDir = resolve(
  projectDir,
  "data/campaigns/esocial-orgaos-publicos-2026-11",
);
const sourcePath = resolve(campaignDir, "candidatos-principais.csv");
const batchSize = 300;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function writePrivate(path, content) {
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

function csv(emails) {
  return ["email", ...emails.map((email) => `"${email.replaceAll('"', '""')}"`)].join("\n") + "\n";
}

const sourceBytes = readFileSync(sourcePath);
const rows = parse(sourceBytes, {
  bom: true,
  columns: true,
  skip_empty_lines: true,
});
const emails = [...new Set(rows.map((row) => String(row.email || "").trim().toLowerCase()))]
  .filter(Boolean)
  .sort((a, b) => a.localeCompare(b));

if (emails.length !== 364) {
  throw new Error(`Esperados 364 contatos; encontrados ${emails.length}.`);
}

const batches = [
  { id: "A", emails: emails.slice(0, batchSize) },
  { id: "B", emails: emails.slice(batchSize) },
];

const outputs = {};
for (const batch of batches) {
  const filename = `brevo-lote-${batch.id.toLowerCase()}.csv`;
  const content = csv(batch.emails);
  writePrivate(resolve(campaignDir, filename), content);
  outputs[batch.id] = {
    filename,
    count: batch.emails.length,
    sha256: sha256(content),
    firstEmail: batch.emails.at(0),
    lastEmail: batch.emails.at(-1),
  };
}

const manifest = {
  version: 1,
  generatedAt: new Date().toISOString(),
  source: "candidatos-principais.csv",
  sourceSha256: sha256(sourceBytes),
  strategy: "ordenação alfabética estável; lote A com 300 e lote B com 64",
  outputs,
  schedule: {
    "EMA-01": { A: "2026-10-23T09:15:00-03:00", B: "2026-10-26T09:15:00-03:00" },
    "EMA-02": { A: "2026-10-29T09:15:00-03:00", B: "2026-10-30T09:15:00-03:00" },
    "EMA-03": { A: "2026-11-03T09:15:00-03:00", B: "2026-11-04T09:15:00-03:00" },
  },
  note: "EMA-03 permanece sem público operacional até existir interesse atual identificado.",
};
writePrivate(resolve(campaignDir, "brevo-lotes.json"), `${JSON.stringify(manifest, null, 2)}\n`);

process.stdout.write(`${JSON.stringify({ status: "prepared", outputs }, null, 2)}\n`);
