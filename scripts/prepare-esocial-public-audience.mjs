#!/usr/bin/env node
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "csv-parse/sync";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const projectDir = resolve(scriptDir, "..");
const source = resolve(
  projectDir,
  "data/imports/historico-20261019/mapa-completo.csv",
);
const outputDir = resolve(
  projectDir,
  "data/campaigns/esocial-orgaos-publicos-2026-11",
);

const PUBLIC_DOMAIN = /(\.gov\.br|\.jus\.br|\.leg\.br|\.mil\.br|\.mp\.br|\.def\.br)$/i;
const ESOCIAL_TAG = "Histórico: eSocial";
const EXPECTED = { primary: 364, expanded: 496 };

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function publicDomain(email) {
  const at = email.lastIndexOf("@");
  return at > 0 ? PUBLIC_DOMAIN.test(email.slice(at + 1)) : false;
}

function historicalTags(value) {
  return String(value || "")
    .split("; ")
    .map((item) => item.trim())
    .filter(Boolean);
}

function select(rows, predicate) {
  const unique = new Map();
  for (const row of rows) {
    const email = normalizeEmail(row.email);
    if (!email || !publicDomain(email) || !predicate(row)) continue;
    unique.set(email, {
      email,
      criterio: row.tag_principal === ESOCIAL_TAG ? "principal" : "historico",
    });
  }
  return [...unique.values()].sort((a, b) => a.email.localeCompare(b.email));
}

function csv(rows) {
  const quote = (value) => `"${String(value).replaceAll('"', '""')}"`;
  const header = [
    "email",
    "criterio",
    "instituicao_confirmada",
    "vinculo_atual_confirmado",
    "cargo_ou_area",
    "interesse_atual_confirmado",
    "matriculado_na_turma",
    "decisao_revisor",
  ];
  return [
    header.join(","),
    ...rows.map((row) =>
      [row.email, row.criterio, "", "", "", "", "", ""]
        .map(quote)
        .join(","),
    ),
  ].join("\n") + "\n";
}

function writePrivate(path, content) {
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

const sourceBytes = readFileSync(source);
const rows = parse(sourceBytes, {
  bom: true,
  columns: true,
  skip_empty_lines: true,
  relax_column_count: false,
});

const primary = select(rows, (row) => row.tag_principal === ESOCIAL_TAG);
const expanded = select(rows, (row) =>
  historicalTags(row.todas_tags_historicas).includes(ESOCIAL_TAG),
);
const expandedEmails = new Set(expanded.map((row) => row.email));

if (primary.some((row) => !expandedEmails.has(row.email))) {
  throw new Error("O conjunto principal não é subconjunto do ampliado.");
}
if (primary.length !== EXPECTED.primary || expanded.length !== EXPECTED.expanded) {
  throw new Error(
    `Contagens divergentes: principal=${primary.length}, ampliado=${expanded.length}.`,
  );
}

mkdirSync(outputDir, { recursive: true, mode: 0o700 });
chmodSync(outputDir, 0o700);

const primaryCsv = csv(primary);
const expandedCsv = csv(expanded);
const primaryPath = resolve(outputDir, "candidatos-principais.csv");
const expandedPath = resolve(outputDir, "candidatos-ampliados.csv");
writePrivate(primaryPath, primaryCsv);
writePrivate(expandedPath, expandedCsv);

const manifest = {
  version: 1,
  campaign: "rh-esocial-publico-2026-11",
  status: "candidatos_pendentes_de_revisao_e_elegibilidade",
  generatedAt: new Date().toISOString(),
  source: "data/imports/historico-20261019/mapa-completo.csv",
  sourceSha256: sha256(sourceBytes),
  criteria: {
    publicDomainSuffixes: [
      ".gov.br",
      ".jus.br",
      ".leg.br",
      ".mil.br",
      ".mp.br",
      ".def.br",
    ],
    primary: "tag_principal igual a Histórico: eSocial e domínio público estrito",
    expanded: "Histórico: eSocial presente em todas_tags_historicas e domínio público estrito",
  },
  counts: { primary: primary.length, expanded: expanded.length },
  outputs: {
    primary: {
      path: "candidatos-principais.csv",
      sha256: sha256(primaryCsv),
    },
    expanded: {
      path: "candidatos-ampliados.csv",
      sha256: sha256(expandedCsv),
    },
  },
  limits: [
    "Histórico de eSocial não prova interesse atual.",
    "Domínio público estrito não prova vínculo atual, cargo ou natureza jurídica.",
    "A seleção não considera supressões, status atual, consentimento atual ou matrículas confirmadas da base de produção.",
    "Nenhum arquivo é segmento operacional até revisão humana privada e reconciliação com a base de produção.",
  ],
};
const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
writePrivate(resolve(outputDir, "manifesto.json"), manifestText);

process.stdout.write(
  `${JSON.stringify({
    status: "prepared",
    outputDir,
    counts: manifest.counts,
    hashes: {
      primary: manifest.outputs.primary.sha256,
      expanded: manifest.outputs.expanded.sha256,
      manifest: sha256(manifestText),
    },
  })}\n`,
);
