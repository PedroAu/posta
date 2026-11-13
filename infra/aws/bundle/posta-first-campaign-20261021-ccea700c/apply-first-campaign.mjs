import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { campaignSchema } from "/app/server/domain.mjs";

const databasePath = process.env.DATABASE_PATH;
const campaignPath = process.env.CAMPAIGN_PATH;
const tokenPath = process.env.TOKEN_PATH;
if (!databasePath || !campaignPath || !tokenPath)
  throw new Error("DATABASE_PATH, CAMPAIGN_PATH e TOKEN_PATH são obrigatórios.");
if (
  process.env.SEND_ENABLED !== "false" ||
  process.env.TEST_SEND_ENABLED !== "false"
)
  throw new Error("Os dois controles de envio precisam estar desabilitados.");

const address =
  "QS 03 Lote 3, Ed. Pátio Capital, Sala 1105, Águas Claras - DF, 71953-000";
const entityId = "rhcursos-esocial-publico-2026-11-ema01-v2";
const technicalEmail = "posta-validacao-descadastro-20261021@example.invalid";
const campaignBytes = readFileSync(campaignPath);
const campaign = campaignSchema.parse(JSON.parse(campaignBytes));
if (campaign.audienceMode !== "fixed" || campaign.audienceEmails.length !== 364)
  throw new Error("O rascunho precisa conter a lista fixa de 364 endereços.");

const db = new DatabaseSync(databasePath);
db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
try {
  const owner = db
    .prepare("SELECT id,tenant FROM users WHERE email=?")
    .get("pedro@rhcursos.com.br");
  if (!owner) throw new Error("Workspace proprietário não encontrado.");
  const activeJobs = db
    .prepare(
      "SELECT COUNT(*) AS n FROM jobs WHERE tenant=? AND status IN ('queued','processing')",
    )
    .get(owner.tenant).n;
  if (activeJobs) throw new Error("Existem jobs ativos; publicação interrompida.");

  const contacts = db
    .prepare("SELECT email,status,consent FROM contacts WHERE tenant=?")
    .all(owner.tenant);
  const byEmail = new Map(contacts.map((contact) => [contact.email, contact]));
  const excluded = campaign.audienceEmails.filter((email) => {
    const contact = byEmail.get(email);
    return !contact || contact.status !== "subscribed" || !contact.consent;
  });
  const suppressed = new Set(
    db
      .prepare("SELECT email FROM suppressions WHERE tenant=?")
      .all(owner.tenant)
      .map(({ email }) => email),
  );
  if (excluded.length || campaign.audienceEmails.some((email) => suppressed.has(email)))
    throw new Error(
      `Lista fixa não reconciliada: excluded=${excluded.length}, suppressed=${campaign.audienceEmails.filter((email) => suppressed.has(email)).length}`,
    );

  const tenant = db.prepare("SELECT settings FROM tenants WHERE id=?").get(owner.tenant);
  const settings = JSON.parse(tenant.settings);
  settings.address = address;
  db.prepare("UPDATE tenants SET settings=? WHERE id=?").run(
    JSON.stringify(settings),
    owner.tenant,
  );

  const desired = { ...campaign, status: "draft" };
  const existing = db
    .prepare("SELECT data FROM entities WHERE id=? AND tenant=? AND kind='campaigns'")
    .get(entityId, owner.tenant);
  if (existing) {
    if (JSON.stringify(JSON.parse(existing.data)) !== JSON.stringify(desired))
      throw new Error("O id está ocupado por outro conteúdo de campanha.");
  } else {
    db.prepare("INSERT INTO entities(id,tenant,kind,data,created) VALUES(?,?,?,?,?)").run(
      entityId,
      owner.tenant,
      "campaigns",
      JSON.stringify(desired),
      new Date().toISOString(),
    );
  }
  if (
    db.prepare("SELECT 1 FROM contacts WHERE tenant=? AND email=?").get(
      owner.tenant,
      technicalEmail,
    ) ||
    db.prepare("SELECT 1 FROM suppressions WHERE tenant=? AND email=?").get(
      owner.tenant,
      technicalEmail,
    ) ||
    db.prepare("SELECT 1 FROM jobs WHERE tenant=? AND email=?").get(
      owner.tenant,
      technicalEmail,
    )
  )
    throw new Error("Resíduo de validação técnica encontrado.");

  const contactId = randomUUID();
  const jobId = randomUUID();
  const token = randomBytes(32).toString("hex");
  const now = new Date().toISOString();
  db.prepare("INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)").run(
    contactId,
    owner.tenant,
    technicalEmail,
    "Validação técnica de descadastro",
    "Validação técnica",
    "subscribed",
    1,
    "Validação técnica sem envio",
    now,
  );
  db.prepare(
    "INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    jobId,
    owner.tenant,
    "technical-unsubscribe-validation",
    contactId,
    technicalEmail,
    "accepted",
    "ses-test",
    "Validação técnica sem transmissão",
    "Validação técnica sem transmissão",
    JSON.stringify({ name: "RH Cursos & Soluções", address: "pedro@rhcursos.com.br" }),
    "pedro@rhcursos.com.br",
    token,
    now,
  );
  db.exec("COMMIT");
  writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  chmodSync(tokenPath, 0o600);
  process.stdout.write(
    `${JSON.stringify({
      campaignId: entityId,
      draftSha256: createHash("sha256").update(campaignBytes).digest("hex"),
      requested: campaign.audienceEmails.length,
      eligible: campaign.audienceEmails.length,
      addressUpdated: true,
      technicalUnsubscribeFixtureCreated: true,
      externalMessagesSent: 0,
    })}\n`,
  );
} catch (error) {
  db.exec("ROLLBACK");
  throw error;
} finally {
  db.close();
}
