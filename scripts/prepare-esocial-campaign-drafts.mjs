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
const agencyDir = process.env.ESOCIAL_CAMPAIGN_SOURCE_DIR
  ? resolve(process.env.ESOCIAL_CAMPAIGN_SOURCE_DIR)
  : resolve(projectDir, "../../Agencia Marketing/campanhas/esocial-piloto");
const outputDir = resolve(
  projectDir,
  "data/campaigns/esocial-orgaos-publicos-2026-11",
);
const textSource = resolve(agencyDir, "producao-v2/textos.json");
const calendarSource = resolve(agencyDir, "calendario-v1/calendario.json");
const audienceSource = resolve(outputDir, "candidatos-principais.csv");
const EXPECTED = {
  texts: "02be2756d778887c35405d0c10f16336f2a18fe1a809071e9e0a3584e6320246",
  calendar: "4472b0ad1f352ff7d375754592dfa7e9a933612dd21b4d0cf4053ebeb8e061cf",
};
const SCHEDULE = {
  "EMA-01": "2026-10-23T09:15:00-03:00",
  "EMA-02": "2026-10-29T09:15:00-03:00",
  "EMA-03": "2026-11-03T09:15:00-03:00",
};
const MARKDOWN_HASHES = {
  "EMA-01": "135667d03e9bb256dc329199e44c6c4dfb1c911e0cb95f7ad821846a1721e1e9",
  "EMA-02": "bda5691819c8b4ea0481e5400eabc8f87253af7a4b6e841f9348edcb99627333",
  "EMA-03": "775d88c19874652a27e84683a61393cd0f2e401ac94c07740cc637f7b0554984",
};

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function writePrivate(path, value) {
  const content = typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`;
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
  return sha256(content);
}

const textBytes = readFileSync(textSource);
const calendarBytes = readFileSync(calendarSource);
if (sha256(textBytes) !== EXPECTED.texts || sha256(calendarBytes) !== EXPECTED.calendar) {
  throw new Error("As fontes da campanha mudaram; refaça a revisão antes de preparar o Posta.");
}

const texts = JSON.parse(textBytes);
const emails = texts.pecas.filter((item) => Object.hasOwn(SCHEDULE, item.id));
if (emails.length !== 3) throw new Error("As três peças EMA esperadas não foram encontradas.");
const audienceBytes = readFileSync(audienceSource);
const audienceEmails = parse(audienceBytes, {
  columns: true,
  skip_empty_lines: true,
}).map((row) => String(row.email || "").trim().toLowerCase());
if (
  audienceEmails.length !== 364 ||
  new Set(audienceEmails).size !== audienceEmails.length ||
  audienceEmails.some((email) => !/^[^@\s]+@[^@\s]+$/.test(email))
) {
  throw new Error("O núcleo principal precisa conter 364 emails únicos e válidos.");
}

mkdirSync(outputDir, { recursive: true, mode: 0o700 });
chmodSync(outputDir, 0o700);

const drafts = [];
for (const email of emails) {
  const markdownPath = resolve(agencyDir, `producao-v2/textos/${email.id}.md`);
  if (sha256(readFileSync(markdownPath)) !== MARKDOWN_HASHES[email.id]) {
    throw new Error(`${email.id}: Markdown divergente da versão revisada.`);
  }
  const payload = {
    name: `eSocial Órgãos Públicos 2026-11 · ${email.id} · ${email.id === "EMA-01" ? "v2" : "v1"}`,
    subject: email.assunto,
    preheader: email.preheader,
    senderName: "RH Cursos & Soluções",
    senderEmail: "pedro@rhcursos.com.br",
    replyTo: "pedro@rhcursos.com.br",
    audienceMode: email.id === "EMA-01" ? "fixed" : "segment",
    audienceName:
      email.id === "EMA-01"
        ? "Núcleo eSocial institucional · 364 candidatos"
        : "",
    audienceEmails: email.id === "EMA-01" ? audienceEmails : [],
    segment:
      email.id === "EMA-01"
        ? ""
        : "PENDENTE: público eSocial órgãos públicos 2026-11",
    blocks: [
      {
        id: `${email.id}-titulo`,
        type: "heading",
        content: email.titulo,
        url: "",
        color: "#45354d",
      },
      {
        id: `${email.id}-corpo`,
        type: "text",
        content: email.corpo,
        url: "",
        color: "#45354d",
      },
      {
        id: `${email.id}-cta`,
        type: "button",
        content: email.cta,
        url: email.link,
        color: "#45354d",
      },
    ],
    scheduledAt: null,
  };
  const path = resolve(outputDir, `${email.id.toLowerCase()}-rascunho-posta.json`);
  const payloadHash = writePrivate(path, payload);
  drafts.push({
    id: email.id,
    desiredScheduledAt: SCHEDULE[email.id],
    sourceMarkdown: `producao-v2/textos/${email.id}.md`,
    sourceMarkdownSha256: MARKDOWN_HASHES[email.id],
    draftPath: `${email.id.toLowerCase()}-rascunho-posta.json`,
    draftSha256: payloadHash,
    audience:
      email.id === "EMA-01"
        ? "lista fixa de 364 candidatos institucionais; exige reconciliação integral com a produção antes da aprovação final"
        : email.id === "EMA-03"
        ? "gestores de pessoal/capacitação com interesse atual identificado; indisponível nos campos atuais do Posta"
        : "candidatos principais após revisão humana e reconciliação com consentimento, status, supressões e matrículas",
    state:
      email.id === "EMA-01"
        ? "prepared_fixed_audience_awaiting_production_reconciliation_and_final_approval"
        : "prepared_not_created_not_scheduled",
  });
}

const plan = {
  version: 1,
  campaign: "rh-esocial-publico-2026-11",
  timezone: "America/Sao_Paulo",
  generatedAt: new Date().toISOString(),
  status: "prepared_blocked_before_real_scheduling",
  userInstruction:
    "Coordenador solicitado a selecionar clientes do público-alvo e agendar os e-mails da campanha; a instrução não substitui gates técnicos, elegibilidade individual ou autenticação.",
  offerChecked: {
    date: "2026-10-21",
    url: "https://www.rhcursos.com.br/cursos/curso-de-esocial-formacao-de-especialista-para-atuar-nos-orgaos-publicos-nos-regimes-rgps-rpps",
    observed:
      "Inscrições abertas; 17–20/11/2026; 32h presencial em São Paulo/SP; Ester Lima; valor de referência R$ 3.990,90; pré-inscrição sujeita a análise.",
    limit: "Página pública não confirma realização, capacidade, vínculo ou matrícula.",
  },
  sourceHashes: {
    textsJson: EXPECTED.texts,
    calendarJson: EXPECTED.calendar,
    primaryAudienceCsv: sha256(audienceBytes),
  },
  drafts,
  blockers: [
    "Autenticação atual do Posta não disponível nesta execução.",
    "Sessão AWS expirada; estado atual de SES, fila, backup e variáveis do container não reconfirmado.",
    "A função Agendar do Posta executa somente simulação local; envio real agendado não existe na versão publicada.",
    "SEND_ENABLED e TEST_SEND_ENABLED estavam falsos na última evidência de 19/10/2026.",
    "Endereço físico e descadastro efetivo permaneciam pendentes na última evidência.",
    "A lista fixa foi implementada localmente, mas ainda precisa ser publicada e reconciliada com a base de produção.",
    "EMA-03 exige cargo/interesse atual identificado, campos ausentes na base atual.",
    "Aprovação humana das peças, calendário e revisão técnica continuava pendente no estado da Agência; o pedido atual autoriza preparar/agendar, mas não resolve validações técnicas ausentes.",
  ],
  nextSafeAction:
    "Autenticar Posta e AWS; publicar a lista fixa; reconciliar os 364 candidatos na produção; concluir endereço e descadastro; criar o EMA-01 como rascunho e manter todos os envios desabilitados até aprovação final.",
};
const planHash = writePrivate(resolve(outputDir, "plano-agendamento.json"), plan);

const firstDraft = drafts.find((draft) => draft.id === "EMA-01");
writePrivate(resolve(outputDir, "aprovacao-primeira-campanha.json"), {
  version: 1,
  campaign: "rh-esocial-publico-2026-11",
  piece: "EMA-01",
  status: "awaiting_final_approval",
  draftPath: firstDraft.draftPath,
  draftSha256: firstDraft.draftSha256,
  audience: {
    name: "Núcleo eSocial institucional · 364 candidatos",
    requested: audienceEmails.length,
    sourcePath: "candidatos-principais.csv",
    sourceSha256: sha256(audienceBytes),
    productionEligible: null,
    reconciliation: "pending_production_authentication",
  },
  requiredSendControls: {
    SEND_ENABLED: false,
    TEST_SEND_ENABLED: false,
  },
  approvalScope:
    "A aprovação final deve citar este draftSha256 e a contagem productionEligible após a reconciliação.",
});

process.stdout.write(
  `${JSON.stringify({
    status: plan.status,
    outputDir,
    drafts: drafts.map(({ id, desiredScheduledAt, state }) => ({ id, desiredScheduledAt, state })),
    planSha256: planHash,
  })}\n`,
);
