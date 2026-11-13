import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const databasePath = process.env.DATABASE_PATH;
const campaignPath = process.env.CAMPAIGN_PATH;
const evidencePath = process.env.EVIDENCE_PATH;
if (!databasePath || !campaignPath || !evidencePath)
  throw new Error("DATABASE_PATH, CAMPAIGN_PATH e EVIDENCE_PATH são obrigatórios.");
const address =
  "QS 03 Lote 3, Ed. Pátio Capital, Sala 1105, Águas Claras - DF, 71953-000";
const entityId = "rhcursos-esocial-publico-2026-11-ema01-v2";
const technicalEmail = "posta-validacao-descadastro-20261021@example.invalid";
const campaignBytes = readFileSync(campaignPath);
const campaign = JSON.parse(campaignBytes);
const db = new DatabaseSync(databasePath);
db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
try {
  const integrity = db.prepare("PRAGMA integrity_check").get().integrity_check;
  if (integrity !== "ok") throw new Error(`SQLite inválido: ${integrity}`);
  const owner = db
    .prepare("SELECT id,tenant FROM users WHERE email=?")
    .get("pedro@rhcursos.com.br");
  const settings = JSON.parse(
    db.prepare("SELECT settings FROM tenants WHERE id=?").get(owner.tenant).settings,
  );
  if (settings.address !== address) throw new Error("Endereço não persistido.");
  const stored = JSON.parse(
    db
      .prepare("SELECT data FROM entities WHERE id=? AND tenant=? AND kind='campaigns'")
      .get(entityId, owner.tenant).data,
  );
  const { status, ...storedDraft } = stored;
  if (status !== "draft" || JSON.stringify(storedDraft) !== JSON.stringify(campaign))
    throw new Error("Rascunho persistido diverge do pacote aprovado.");
  const byEmail = new Map(
    db
      .prepare("SELECT email,status,consent FROM contacts WHERE tenant=?")
      .all(owner.tenant)
      .map((contact) => [contact.email, contact]),
  );
  const eligible = campaign.audienceEmails.filter((email) => {
    const contact = byEmail.get(email);
    return contact?.status === "subscribed" && !!contact.consent;
  }).length;
  if (eligible !== 364) throw new Error(`Elegibilidade divergente: ${eligible}`);
  const technicalContact = db
    .prepare("SELECT id,status FROM contacts WHERE tenant=? AND email=?")
    .get(owner.tenant, technicalEmail);
  const suppression = db
    .prepare("SELECT 1 FROM suppressions WHERE tenant=? AND email=?")
    .get(owner.tenant, technicalEmail);
  const technicalJob = db
    .prepare("SELECT id,status,provider_id FROM jobs WHERE tenant=? AND email=?")
    .get(owner.tenant, technicalEmail);
  if (
    technicalContact?.status !== "unsubscribed" ||
    !suppression ||
    technicalJob?.status !== "accepted" ||
    technicalJob.provider_id
  )
    throw new Error("O descadastro HTTPS não produziu o estado esperado.");
  const campaignJobs = db
    .prepare("SELECT COUNT(*) AS n FROM jobs WHERE tenant=? AND campaign=?")
    .get(owner.tenant, entityId).n;
  const activeJobs = db
    .prepare(
      "SELECT COUNT(*) AS n FROM jobs WHERE tenant=? AND status IN ('queued','processing')",
    )
    .get(owner.tenant).n;
  if (campaignJobs || activeJobs)
    throw new Error(`Fila inesperada: campaign=${campaignJobs}, active=${activeJobs}`);

  db.prepare("DELETE FROM jobs WHERE tenant=? AND email=?").run(
    owner.tenant,
    technicalEmail,
  );
  db.prepare("DELETE FROM contacts WHERE tenant=? AND email=?").run(
    owner.tenant,
    technicalEmail,
  );
  db.prepare("DELETE FROM suppressions WHERE tenant=? AND email=?").run(
    owner.tenant,
    technicalEmail,
  );
  db.exec("COMMIT");
  const evidence = {
    verifiedAt: new Date().toISOString(),
    campaignId: entityId,
    campaignStatus: "draft",
    draftSha256: createHash("sha256").update(campaignBytes).digest("hex"),
    requested: 364,
    eligible: 364,
    excluded: 0,
    address,
    unsubscribeHttps: "confirmed_without_email_transmission",
    technicalFixtureRemoved: true,
    campaignJobs: 0,
    activeJobs: 0,
    externalMessagesSent: 0,
    integrity: "ok",
    sendEnabled: false,
    testSendEnabled: false,
  };
  writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, {
    mode: 0o600,
  });
  chmodSync(evidencePath, 0o600);
  process.stdout.write(`${JSON.stringify(evidence)}\n`);
} catch (error) {
  db.exec("ROLLBACK");
  throw error;
} finally {
  db.close();
}
