import {effectiveCampaignStatusSQL} from './campaign-runtime-status.mjs';
import {hashPasswordCredential,verifyPasswordCredentialSync} from './password-credential.mjs';
import { publishedJobsSource, claimPublishedJob, cancelPublishedJobs } from "./published-job-visibility.mjs";
import { listRealScheduleIntents, inspectScheduleOperation, executeScheduleOperation, closeScheduleOperation, requireConsistentScheduleAudit } from "./campaign-schedule-intents.mjs";
import { listQueueReconciliation, closeQueueReconciliation, listUnresolvedSendAttempts } from "./queue-reconciliation.mjs";
import { campaignReport } from "./campaign-report.mjs";
import { insertBoundCampaignJob, suppressContactManually, suppressFromDirectLink } from "./consent-ledger.mjs";
import { closeConsentOperation, executeConsentOperation } from "./consent-operations.mjs";
import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { createSnsVerifier, recordSesEvent, InvalidSnsMessageError } from "./ses-events.mjs";
import { parseContactCsv } from "./contact-import.mjs";
import { createCampaignRevision, approveCampaignRevision, inspectCampaignApproval, inspectCampaignAudience, requireCampaignApproval, requireApprovedJob } from "./campaign-approvals.mjs";
import {
  randomUUID,
  randomBytes,
} from "node:crypto";
import { z } from "zod";
import { resolve } from "node:path";
import { types } from "node:util";
import { createStore, seedDemo } from "./db.mjs";
import { acquireOperation, maintenanceActive } from "./maintenance.mjs";
import { assertRuntimeStoreBinding } from "./operation-runtime-v2.mjs";
import { capturePlainData } from "./plain-data.mjs";
import { InvalidIntakeRequest, validateManualConfirmation, validateOneClick } from "./intake/protocol.mjs";
import { requireSynchronousGuard } from "./intake/guard-result.mjs";
import { parseStrictJson } from "./intake/strict-json.mjs";
import { revisionJson } from "./campaign-revision-http.mjs";
import { SNS_HTTP_ENVELOPE_BYTES } from "./intake/sns-size-limits.mjs";
import { findSessionUser, publicSessionUser } from "./session-identity.mjs";
import {
  campaignSchema,
  contactSchema,
  blockSchema,
  renderEmail,
  checkCampaign,
  eligibleContacts,
  hasPostalAddress,
} from "./domain.mjs";
// Internal composition boundary. This constructor is not an option or fallback
// of createApp/index; tests can exercise the same domain with private doubles.
export function createAppCore(options = {}, internal = {}) {
  // Capture once, before validating or touching a database. In particular,
  // getters cannot swap a previously verified store or runtime afterwards.
  internal = capturePlainData(internal, ["createProvider", "assertSendingAllowed", "assertStartupAuthority", "operationRuntime", "store"]);
  const suppliedOptions = capturePlainData(options, ["dbPath", "env", "verifySns", "transport", "sesClient", "snsClient"]);
  const overrides = suppliedOptions.env === undefined ? Object.freeze(Object.create(null)) : capturePlainData(suppliedOptions.env);
  options = Object.freeze({ ...suppliedOptions, env: overrides });
  if (typeof internal.createProvider !== "function" || typeof internal.assertSendingAllowed !== "function" || types.isProxy(internal.createProvider) || types.isProxy(internal.assertSendingAllowed) || (internal.assertStartupAuthority !== undefined && (typeof internal.assertStartupAuthority !== "function" || types.isProxy(internal.assertStartupAuthority))) || ["verifySns", "transport", "sesClient", "snsClient"].some((key) => types.isProxy(options[key]))) throw new Error("Composição interna inválida.");
  const assertSendingAllowed = () => {
    const result = internal.assertSendingAllowed();
    try { requireSynchronousGuard(result, "Autoridade de envio indisponível."); }
    catch { throw Object.assign(new Error("Autoridade de envio indisponível."), { status: 503 }); }
  };
  const checkStartup = () => { if (internal.assertStartupAuthority) requireSynchronousGuard(internal.assertStartupAuthority(), "Autoridade de inicialização indisponível."); };
  const operationRuntime = internal.operationRuntime;
  const boundStore = internal.store;
  // V2 is an internal composition only: never accept it from HTTP, environment
  // or createApp options. If selected, both its validated store and all of its
  // lifecycle operations are mandatory; errors never fall back to legacy.
  if (operationRuntime) assertRuntimeStoreBinding(operationRuntime, boundStore);
  if (operationRuntime && (!boundStore || ["acquireStartup", "admitHttp", "withHttpWork", "withWorkerWork", "runWorker"].some((key) => typeof operationRuntime[key] !== "function"))) throw new Error("Composição V2 inválida.");
  if (!operationRuntime && boundStore) throw new Error("Composição V2 inválida.");
  const env = { ...process.env, ...options.env },
    store = operationRuntime ? boundStore : createStore(
      options.dbPath || env.DATABASE_PATH || "./data/posta.sqlite",
      { containStartup: true },
    ),
    { db } = store,
    app = express();
  const appUrl = env.APP_URL || "http://127.0.0.1:4311";
  const registrationEnabled =
    env.REGISTRATION_ENABLED !== "false" && env.NODE_ENV !== "production";
  const demoEnabled =
    env.DEMO_ENABLED !== "false" && env.NODE_ENV !== "production";
  // Do not instantiate a provider when starting under maintenance. A restart
  // is required after leaving maintenance; it cannot silently start sending.
  if (operationRuntime) checkStartup();
  const startupRelease = operationRuntime ? operationRuntime.acquireStartup() : store.startupRelease;
  const startedInMaintenance = !startupRelease;
  if (startupRelease) checkStartup();
  const emailProvider = startedInMaintenance ? null : internal.createProvider(env, options);
  const providerFor = (user) => emailProvider.status(user);
  app.disable("x-powered-by");
  // ADR-014 gives these public paths exclusively to the dedicated receiver.
  // Reject a direct V2 app connection before body parsing or any admission
  // that could write to the main database, even if the proxy is misrouted.
  if (operationRuntime) app.use(["/u", "/webhooks/ses"], (_req, res) => {
    res.set({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    res.status(503).end();
  });
  // The path contains a bearer token. Apply these before parsers and
  // maintenance admission so error responses have the same privacy policy.
  app.use('/u/:token', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Content-Type-Options', 'nosniff');
    next();
  });
  // Parsing can wait indefinitely for an incomplete body. It has no database
  // effects, so perform it before acquiring an operation lease. Admission is
  // checked immediately afterwards, before any application handler runs.
  app.post("/u/:token", express.raw({ type: () => true, limit: "16kb", inflate: false }), (_req, _res, next) => next());
  app.use("/u/:token/one-click", express.raw({ type: () => true, limit: "16kb", inflate: false }));
  app.use("/webhooks/ses", rateLimit({ windowMs: 60000, limit: 300 }), express.raw({ type: ["application/json", "text/plain"], limit: SNS_HTTP_ENVELOPE_BYTES, inflate: false }));
  app.post(["/api/campaigns/:id/revisions", "/api/campaigns/:id/revisions/:revision/approve"], revisionJson(2 * 1024 * 1024));
  app.use(express.json({ limit: "2mb" }));
  const v2HttpWork = new WeakMap();
  if (operationRuntime) app.use((req, res, next) => {
    if (startedInMaintenance) return res.status(503).json({ error: "Posta em manutenção." });
    return operationRuntime.admitHttp(req, res, () => {
      req.trackOperation = (handler) => operationRuntime.withHttpWork(req, async (work) => {
        if (v2HttpWork.has(req)) throw new Error("Trabalho HTTP indisponível.");
        v2HttpWork.set(req, work);
        try { return await handler(); }
        finally { v2HttpWork.delete(req); }
      });
      next();
    });
  });
  else app.use((req, res, next) => {
    // Reserve every request, including GET routes which refresh providers.
    const release = acquireOperation(db, "http");
    if (!release || startedInMaintenance) {
      release?.();
      return res.status(503).json({ error: "Posta em manutenção." });
    }
    let terminal = false;
    let pending = 0;
    const settle = () => {
      if (!terminal || pending !== 0) return;
      try { release(); }
      catch { console.error("Operação não pôde ser liberada; requer reconciliação."); }
    };
    req.trackOperation = async (handler) => {
      pending++;
      try { return await handler(); }
      finally { pending--; settle(); }
    };
    res.once("finish", () => { terminal = true; settle(); });
    res.once("close", () => { terminal = true; settle(); });
    next();
  });
  if (env.TRUST_PROXY === "1") app.set("trust proxy", 1);
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          "style-src": ["'self'", "'unsafe-inline'"],
          "img-src": ["'self'", "data:", "https:"],
          "frame-src": ["'self'", "about:"],
        },
      },
    }),
  );
  app.use(
    "/api",
    rateLimit({
      windowMs: 60000,
      limit: 300,
      standardHeaders: "draft-8",
      legacyHeaders: false,
    }),
  );
  const authLimiter = rateLimit({
    windowMs: 900000,
    limit: 30,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  });
  app.use("/api", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const origin = req.headers.origin;
      // A browser cannot attach this non-simple header across origins without
      // a successful CORS preflight. Non-browser clients may use it when they
      // do not send Origin. A supplied Origin must always be trusted.
      if (!origin && req.headers["x-posta-request"] !== "1")
        return res.status(403).json({ error: "Origem ou confirmação de cliente necessária." });
      if (origin) {
      try {
        if (
          new URL(origin).origin !== origin ||
          ![
            new URL(appUrl).origin,
            ...(env.NODE_ENV === "production"
              ? []
              : ["http://localhost:4310", "http://127.0.0.1:4310"]),
          ].includes(origin)
        )
          return res.status(403).json({ error: "Origem não autorizada." });
      } catch {
        return res.status(403).json({ error: "Origem inválida." });
      }
      }
    }
    next();
  });
  const tokenFrom = (req) => {
    const cookies = (req.headers.cookie || "")
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.startsWith("posta_session="));
    return cookies.length === 1 ? cookies[0].slice("posta_session=".length) : undefined;
  };
  const current = (req) => findSessionUser(db, tokenFrom(req), Date.now());
  const publicUser = publicSessionUser;
  function createSession(res, id) {
    const token = randomBytes(32).toString("hex");
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(
      token,
      id,
      Date.now() + 7 * 86400000,
    );
    res.cookie("posta_session", token, {
      httpOnly: true,
      sameSite: "strict",
      secure: appUrl.startsWith("https://"),
      maxAge: 7 * 86400000,
      path: "/",
    });
    return token;
  }
  const requireUser = (req, res, next) => {
    req.user = current(req);
    if (!req.user)
      return res
        .status(401)
        .json({ error: "Entre na sua conta para continuar." });
    req.tenant = req.user.tenant;
    next();
  };
  const fail = (status, message) =>
    Object.assign(new Error(message), { status });
  const owned = (req, kind, id) => {
    const item = store.get(req.tenant, kind, id);
    if (!item) throw fail(404, "Item não encontrado.");
    return item;
  };
  app.get("/api/health", (_req, res) => res.json({ ok: true }));
  app.get("/api/session", (req, res) => {
    const user = current(req);
    res.json({
      user: user ? publicUser(user) : null,
      demoAvailable: demoEnabled,
      registrationAvailable: registrationEnabled,
    });
  });
  app.post("/api/auth/demo", authLimiter, (req, res) => {
    if (!demoEnabled) throw fail(403, "Demonstração indisponível.");
    const id = seedDemo(store);
    createSession(res, id);
    res.json({ ok: true });
  });
  app.post("/api/auth/register", authLimiter, (req, res) => {
    if (!registrationEnabled)
      throw fail(
        403,
        "Cadastro público desabilitado. Use sua conta existente.",
      );
    const data = z
      .object({
        name: z.string().trim().min(2).max(100),
        company: z.string().trim().min(2).max(100),
        email: z.email().transform((s) => s.toLowerCase()),
        password: z.string().min(12).max(200),
      })
      .parse(req.body);
    if (db.prepare("SELECT id FROM users WHERE email=?").get(data.email))
      throw fail(409, "Este email já está cadastrado.");
    const tenant = randomUUID(),
      id = randomUUID();
    db.exec("BEGIN");
    try {
      db.prepare("INSERT INTO tenants VALUES(?,?,0,?)").run(
        tenant,
        data.company,
        JSON.stringify({
          company: data.company,
          address: "",
          senderName: data.company,
          senderEmail: data.email,
          replyTo: data.email,
        }),
      );
      db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run(
        id,
        tenant,
        data.email,
        data.name,
        hashPasswordCredential(data.password),
      );
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    createSession(res, id);
    res.status(201).json({ ok: true });
  });
  app.post("/api/auth/login", authLimiter, (req, res) => {
    const data = z
      .object({ email: z.email(), password: z.string().max(200) })
      .parse(req.body);
    const user = db
      .prepare("SELECT * FROM users WHERE email=?")
      .get(data.email.toLowerCase());
    if (!user || !verifyPasswordCredentialSync(data.password, user.password))
      throw fail(401, "Email ou senha incorretos.");
    createSession(res, user.id);
    res.json({ ok: true });
  });
  app.post("/api/auth/logout", (req, res) => {
    db.prepare("DELETE FROM sessions WHERE token=?").run(tokenFrom(req) || "");
    res.clearCookie("posta_session", { path: "/" });
    res.json({ ok: true });
  });
  app.use("/api", requireUser);
  const requireConfiguredOwner = (req, res, next) => {
    const owner = typeof env.SES_OWNER_EMAIL === 'string' ? env.SES_OWNER_EMAIL.trim().toLowerCase() : '';
    if (!owner || !z.email().safeParse(owner).success || req.user.email.toLowerCase() !== owner || req.user.demo) return res.status(403).json({ error: 'Acesso restrito ao proprietário configurado.' });
    next();
  };
  app.get('/api/reconciliation', requireConfiguredOwner, (req, res) => {
    const query = z.object({ campaign: z.string().min(1).max(128).optional(), job: z.string().min(1).max(128).optional(), cursor: z.string().min(1).max(512).optional() }).strict().parse(req.query);
    res.json(listQueueReconciliation(store, req.tenant, query));
  });
  app.get('/api/reconciliation/attempts', requireConfiguredOwner, (req, res) => {
    const query = z.object({ cursor: z.string().min(1).max(36).optional() }).strict().parse(req.query);
    res.json(listUnresolvedSendAttempts(store, req.tenant, query));
  });
  app.post('/api/reconciliation/:job/close', requireConfiguredOwner, (req, res) => {
    const parsed = z.object({ evidence: z.enum(['provider_reviewed','provider_unavailable']), reason: z.enum(['no_further_action','unable_to_confirm']) }).strict().parse(req.body);
    res.json(closeQueueReconciliation(store, { tenant:req.tenant, actor:req.user.id, job:req.params.job, ...parsed }));
  });
  // This only records an explicit grant supplied by the owner. It cannot
  // reinstate a suppressed contact, infer an old grant or enable delivery.
  app.get('/api/contacts/:contact/consents', requireConfiguredOwner, (req, res) => {
    const contact = db.prepare('SELECT id FROM contacts WHERE tenant=? AND id=?').get(req.tenant, req.params.contact);
    if (!contact) throw fail(404, 'Contato não encontrado.');
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='intake_subscription_epochs'").get()) throw fail(503, 'Registro de consentimento indisponível.');
    const epochs = db.prepare('SELECT epoch_id AS epochId,purpose_id AS purpose,current FROM intake_subscription_epochs WHERE tenant=? AND contact=? ORDER BY purpose_id,epoch_id').all(req.tenant, contact.id);
    res.json({ contactId: contact.id, epochs: epochs.map(row => ({ ...row, current: row.current === 1 })) });
  });
  app.post('/api/contacts/:contact/consents', requireConfiguredOwner, (req, res) => {
    res.status(410).json({error:'Use uma operação de consentimento reconciliável.'});
  });
  app.post('/api/contacts/:contact/consent-operations/:operationId', requireConfiguredOwner, (req, res) => {
    const data = z.object({ purpose: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/), evidence: z.string().trim().min(1).refine(value => Buffer.byteLength(value) <= 2048), consentConfirmed: z.literal(true) }).strict().parse(req.body);
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='intake_consent_operations'").get()) throw fail(503, 'Registro de consentimento indisponível.');
    res.json(executeConsentOperation(db,{tenant:req.tenant,actor:req.user.id,contact:req.params.contact,operationId:req.params.operationId,...data}));
  });
  app.post('/api/contacts/:contact/consent-operations/:operationId/close', requireConfiguredOwner, (req, res) => {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='intake_consent_operations'").get()) throw fail(503, 'Registro de consentimento indisponível.');
    res.json(closeConsentOperation(db,{tenant:req.tenant,actor:req.user.id,contact:req.params.contact,operationId:req.params.operationId}));
  });
  const tracked = (handler) => (req, res, next) =>
    req.trackOperation(() => handler(req, res, next)).catch(next);
  app.post("/api/provider/check", tracked(async (req, res) => {
    if (!providerFor(req.user).canCheck)
      throw fail(403, "Entre com a conta proprietária para consultar o SES.");
    await emailProvider.refresh();
    res.json(providerFor(req.user));
  }));
  app.get("/api/state", (req, res) => {
    res.json({
      user: publicUser(req.user),
      settings: JSON.parse(req.user.settings),
      provider: providerFor(req.user),
      contacts: store.contacts(req.tenant),
      campaigns: store.list(req.tenant, "campaigns"),
      templates: store.list(req.tenant, "templates"),
      segments: store.list(req.tenant, "segments"),
      automations: store.list(req.tenant, "automations"),
      deliveryStats: db
        .prepare(`SELECT campaign,status,COUNT(*) AS count FROM ${publishedJobsSource(db)} WHERE tenant=? GROUP BY campaign,status`)
        .all(req.tenant),
      feedbackStats: db
        .prepare(`SELECT f.status,COUNT(*) AS count FROM job_feedback f JOIN ${publishedJobsSource(db)} j ON j.id=f.job WHERE j.tenant=? GROUP BY f.status`)
        .all(req.tenant),
      dailyStats: db
        .prepare(`SELECT substr(created,1,10) AS day,COUNT(*) AS count FROM ${publishedJobsSource(db)} WHERE tenant=? AND status='accepted' GROUP BY day ORDER BY day`)
        .all(req.tenant),
      inbox: db
        .prepare(`SELECT j.id,j.campaign,j.email,j.status,j.mode,j.subject,j.created,j.error,j.provider_id,f.status AS delivery_status FROM ${publishedJobsSource(db)} j LEFT JOIN job_feedback f ON f.job=j.id WHERE j.tenant=? ORDER BY j.created DESC LIMIT 500`)
        .all(req.tenant),
    });
  });
  app.get('/api/campaigns/:id/report', requireConfiguredOwner, (req, res) => {
    const report = campaignReport(db, { tenant: req.tenant, campaign: req.params.id });
    if (!report) throw fail(404, 'Campanha não encontrada.');
    res.json(report);
  });
  app.put("/api/settings", (req, res) => {
    const data = z
      .object({
        company: z.string().trim().min(2).max(100),
        address: z.string().max(300),
        senderName: z.string().max(100),
        senderEmail: z.union([z.email(), z.literal("")]),
        replyTo: z.union([z.email(), z.literal("")]),
      })
      .parse(req.body);
    if (data.address.trim() && !hasPostalAddress(data.address))
      throw fail(
        400,
        "Informe o endereço físico da empresa no endereço postal. Emails pertencem aos campos de remetente e resposta.",
      );
    db.prepare("UPDATE tenants SET name=?,settings=? WHERE id=?").run(
      data.company,
      JSON.stringify(data),
      req.tenant,
    );
    res.json(data);
  });
  app.post("/api/contacts", (req, res) => {
    const data = contactSchema.parse(req.body);
    if (data.status === "subscribed" && !data.consent)
      throw fail(400, "Confirme o consentimento antes de inscrever o contato.");
    if (
      db
        .prepare("SELECT 1 FROM contacts WHERE tenant=? AND email=?")
        .get(req.tenant, data.email)
    )
      throw fail(409, "Este email já existe na sua base.");
    res.status(201).json(store.addContact(req.tenant, data));
  });
  app.post("/api/contacts/import", (req, res, next) => {
    const requestId = randomUUID();
    let summary = {};
    res.set("X-Request-Id", requestId);
    res.on("finish", () =>
      console.info(
        JSON.stringify({
          event: "contact_import",
          requestId,
          status: res.statusCode,
          ...summary,
        }),
      ),
    );
    try {
      const { csv, consent, tag } = z
        .object({
          csv: z.string().min(1).max(1500000),
          consent: z.literal(true),
          tag: z.string().max(80).default("Importados"),
        })
        .parse(req.body);
      let rows;
      try {
        rows = parseContactCsv(csv);
      } catch (error) {
        summary = { reason: error.status ? "columns" : "csv_structure" };
        if (error.status) throw error;
        throw fail(
          400,
          "CSV inválido. Confira separadores, aspas e o número de colunas de cada linha.",
        );
      }
      if (rows.length > 15000)
        throw fail(400, "Importe até 15.000 contatos por arquivo.");
      let imported = 0,
        duplicates = 0;
      const errors = [];
      db.exec("BEGIN");
      try {
        rows.forEach((row, i) => {
          const parsed = contactSchema.safeParse({
            name: row.name,
            email: row.email,
            tag: row.tag || tag,
            consent,
            source: "Importação CSV",
          });
          if (!parsed.success) {
            const fields = parsed.error.issues.map((issue) => issue.path[0]);
            errors.push({
              line: row.line,
              message: fields.includes("name")
                ? "Nome vazio ou maior que 150 caracteres."
                : fields.includes("email")
                  ? "Email inválido. Confira o endereço nesta linha."
                  : "Tag maior que 80 caracteres ou campo inválido.",
            });
            return;
          }
          if (
            db
              .prepare("SELECT 1 FROM contacts WHERE tenant=? AND email=?")
              .get(req.tenant, parsed.data.email)
          ) {
            duplicates++;
            return;
          }
          store.addContact(req.tenant, parsed.data);
          imported++;
        });
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
      summary = {
        rows: rows.length,
        imported,
        duplicates,
        invalid: errors.length,
      };
      res.json({ imported, duplicates, errors, requestId });
    } catch (error) {
      if (!summary.reason)
        summary.reason =
          error instanceof z.ZodError ? "validation" : "import_failed";
      next(error);
    }
  });
  // Bulk edits are atomic and compare each selected tag before changing it.
  app.patch("/api/contacts/tags", (req, res) => {
    const data = z
      .object({
        tag: z.string().trim().max(80),
        contacts: z
          .array(
            z
              .object({
                id: z.string().min(1).max(100),
                expectedTag: z.string().max(80),
              })
              .strict(),
          )
          .min(1)
          .max(1000)
          .refine(
            (items) => new Set(items.map((c) => c.id)).size === items.length,
          ),
      })
      .strict()
      .parse(req.body);
    const find = db.prepare(
      "SELECT id,tag FROM contacts WHERE tenant=? AND id=?",
    );
    const update = db.prepare(
      "UPDATE contacts SET tag=? WHERE tenant=? AND id=?",
    );
    db.exec("BEGIN");
    try {
      for (const item of data.contacts) {
        const contact = find.get(req.tenant, item.id);
        if (!contact)
          throw fail(404, "Contato não encontrado. Nenhuma tag foi alterada.");
        if (contact.tag !== item.expectedTag)
          throw fail(
            409,
            "Uma tag mudou desde a seleção. Atualize a lista e selecione novamente; nenhuma tag foi alterada.",
          );
      }
      for (const item of data.contacts)
        update.run(data.tag, req.tenant, item.id);
      db.exec("COMMIT");
      res.json({ updated: data.contacts.length, tag: data.tag });
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
  app.patch("/api/contacts/:id", (req, res) => {
    const c = store.contacts(req.tenant).find((c) => c.id === req.params.id);
    if (!c) throw fail(404, "Contato não encontrado.");
    const data = z
      .union([
        z.object({ status: z.literal("unsubscribed") }).strict(),
        z
          .object({
            name: contactSchema.shape.name,
            tag: z.string().trim().max(80),
            expected: z
              .object({ name: z.string().max(150), tag: z.string().max(80) })
              .strict(),
          })
          .strict(),
      ])
      .parse(req.body);
    if ("status" in data) {
      suppressContactManually(db, { tenant: req.tenant, contact: c.id, actor: req.user.id, now: new Date() });
      return res.json({ ...c, status: data.status });
    }
    if (c.name !== data.expected.name || c.tag !== data.expected.tag)
      throw fail(
        409,
        "Este contato mudou. Atualize os detalhes antes de salvar.",
      );
    db.prepare("UPDATE contacts SET name=?,tag=? WHERE tenant=? AND id=?").run(
      data.name,
      data.tag,
      req.tenant,
      c.id,
    );
    res.json({ ...c, name: data.name, tag: data.tag });
  });
  app.delete("/api/contacts/:id", (req, res) => {
    const c = store.contacts(req.tenant).find((c) => c.id === req.params.id);
    if (!c) throw fail(404, "Contato não encontrado.");
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = db.prepare('SELECT email FROM contacts WHERE tenant=? AND id=?').get(req.tenant, c.id);
      if (!current) throw fail(404, 'Contato não encontrado.');
      const ledgerTables = db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('intake_subscription_epochs','intake_consent_audit')").get().n;
      if (ledgerTables !== 0 && ledgerTables !== 2) throw fail(503, 'Registro de consentimento indisponível.');
      if (ledgerTables === 2 && db.prepare('SELECT 1 FROM intake_subscription_epochs WHERE tenant=? AND contact=? LIMIT 1').get(req.tenant, c.id))
        throw fail(409, 'Contato possui histórico de consentimento e não pode ser excluído por este caminho. Cancele a inscrição para interromper os envios.');
      store.suppress(req.tenant, current.email);
      db.prepare('DELETE FROM contacts WHERE tenant=? AND id=?').run(req.tenant, c.id);
      db.exec('COMMIT');
    } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
    res.json({ ok: true });
  });
  app.post("/api/segments", (req, res) => {
    const data = z
      .object({
        name: z.string().trim().min(1).max(100),
        tag: z.string().trim().min(1).max(80),
      })
      .parse(req.body);
    res.status(201).json(store.save(req.tenant, "segments", data));
  });
  app.post("/api/templates", (req, res) => {
    const data = z
      .object({
        name: z.string().min(1).max(100),
        category: z.string().max(80).default("Meus modelos"),
        accent: z
          .string()
          .regex(/^#[0-9a-f]{6}$/i)
          .default("#e7daee"),
        blocks: z.array(blockSchema).min(1).max(80),
      })
      .parse(req.body);
    res.status(201).json(store.save(req.tenant, "templates", data));
  });
  app.post("/api/campaigns", (req, res) => {
    const data = campaignSchema.parse(req.body);
    res
      .status(201)
      .json(store.save(req.tenant, "campaigns", { ...data, status: "draft" }));
  });
  app.put("/api/campaigns/:id", (req, res) => {
    const old = owned(req, "campaigns", req.params.id);
    if (!["draft", "scheduled"].includes(old.status))
      throw fail(409, "Duplique a campanha para editar uma nova versão.");
    const data = campaignSchema.parse(req.body);
    res.json(
      store.save(
        req.tenant,
        "campaigns",
        { ...old, ...data, status: "draft", scheduledAt: null },
        old.id,
      ),
    );
  });
  // These endpoints only persist review/approval; they never call a provider.
  const approvalStoreReady = () => {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='campaign_revisions'").get() ||
        !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='campaign_approvals'").get())
      throw fail(503, "Revisões indisponíveis: schema ainda não migrado.");
  };
  app.post("/api/campaigns/:id/revisions", (req, res) => {
    approvalStoreReady();
    const input = z.object({ purpose: z.string().min(1).max(1000), windowStart: z.string(), windowEnd: z.string() }).strict().parse(req.body);
    try {
      res.status(201).json(createCampaignRevision(store, { tenant: req.tenant, actor: req.user.id, campaign: req.params.id, ...input }));
    } catch (error) {
      if (error instanceof TypeError) throw fail(400, error.message);
      throw error;
    }
  });
  app.post("/api/campaigns/:id/revisions/:revision/approve", (req, res) => {
    approvalStoreReady();
    z.object({}).strict().parse(req.body);
    res.json(approveCampaignRevision(store, { tenant: req.tenant, actor: req.user.id, campaign: req.params.id, revision: req.params.revision }));
  });
  app.get("/api/campaigns/:id/revisions/:revision", (req, res) => {
    approvalStoreReady();
    res.json(inspectCampaignApproval(store, { tenant: req.tenant, campaign: req.params.id, revision: req.params.revision }));
  });
  app.get("/api/campaigns/:id/revisions/:revision/audience", (req, res) => {
    approvalStoreReady();
    const query = z.object({
      group: z.enum(["requested", "eligible", "excluded"]),
      offset: z.string().regex(/^(0|[1-9]\d*)$/).default("0"),
      limit: z.string().regex(/^[1-9]\d*$/).default("50"),
    }).strict().parse(req.query);
    res.json(inspectCampaignAudience(store, { tenant: req.tenant, campaign: req.params.id, revision: req.params.revision, group: query.group, offset: Number(query.offset), limit: Number(query.limit) }));
  });
  app.post("/api/campaigns/:id/duplicate", (req, res) => {
    const old = owned(req, "campaigns", req.params.id);
    const {
      id,
      created,
      demoMetrics,
      sentAt,
      sendMode,
      pauseReason,
      queueRevision,
      queueUpdatedAt,
      queueUpdatedBy,
      error,
      ...data
    } = old;
    res.status(201).json(
      store.save(req.tenant, "campaigns", {
        ...data,
        name: `${old.name} (cópia)`,
        status: "draft",
        scheduledAt: null,
      }),
    );
  });
  app.get("/api/campaigns/:id/review", tracked(async (req, res) => {
    const campaign = owned(req, "campaigns", req.params.id);
    if (
      (env.SEND_ENABLED === "true" || env.TEST_SEND_ENABLED === "true") &&
      emailProvider.mode === "ses" &&
      providerFor(req.user).canCheck &&
      !providerFor(req.user).ready
    )
      await emailProvider.refresh();
    res.json(
      checkCampaign(
        campaign,
        store.contacts(req.tenant),
        JSON.parse(req.user.settings),
        providerFor(req.user),
      ),
    );
  }));
  app.get("/api/campaigns/:id/preview", (req, res) => {
    const c = owned(req, "campaigns", req.params.id);
    res.json({
      html: renderEmail(c, { name: "Pedro" }, JSON.parse(req.user.settings)),
    });
  });
  app.post("/api/campaigns/:id/test", (req, res) => {
    const c = owned(req, "campaigns", req.params.id);
    const id = randomUUID(),
      token = randomBytes(32).toString("hex");
    db.prepare(
      "INSERT INTO jobs (id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      id,
      req.tenant,
      c.id,
      randomUUID(),
      "previa@teste.local",
      "preview",
      "local",
      renderEmail(c, { name: req.user.name }, JSON.parse(req.user.settings)),
      c.subject || "Prévia sem assunto",
      JSON.stringify({ name: c.senderName, address: c.senderEmail }),
      c.replyTo,
      token,
      new Date().toISOString(),
    );
    res.status(201).json({ id });
  });
  // A technical test targets the configured owner only. It cannot unlock base campaigns.
  app.post("/api/campaigns/:id/send-test", tracked(async (req, res) => {
    assertSendingAllowed();
    if (!providerFor(req.user).testEnabled)
      throw fail(403, "Teste real indisponível para esta conta.");
    const c = owned(req, "campaigns", req.params.id);
    const { email, confirmName } = z
      .object({ email: z.email(), confirmName: z.string() })
      .parse(req.body);
    if (email.toLowerCase() !== emailProvider.owner || confirmName !== c.name)
      throw fail(
        400,
        "Confirme a campanha e use somente o email do proprietário para o teste.",
      );
    if (c.status !== "draft")
      throw fail(409, "Use uma campanha em rascunho para o teste.");
    const contact = store
      .contacts(req.tenant)
      .find((contact) => contact.email === emailProvider.owner);
    if (
      !contact ||
      !contact.consent ||
      contact.status !== "subscribed" ||
      db
        .prepare("SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE")
        .get(req.tenant, emailProvider.owner)
    )
      throw fail(
        400,
        "Cadastre o proprietário com autorização para o teste. Cancelados não recebem emails.",
      );
    const existing = db
      .prepare(`SELECT id,status FROM ${publishedJobsSource(db)} WHERE tenant=? AND campaign=? AND contact=? AND mode='ses-test'`)
      .get(req.tenant, c.id, contact.id);
    if (existing)
      throw fail(
        409,
        "Este rascunho já teve um teste solicitado. Confira o resultado na Caixa de teste antes de qualquer novo envio.",
      );
    await emailProvider.refresh();
    if (!providerFor(req.user).testReady)
      throw fail(
        403,
        "O SES ainda não está pronto para o teste. Verifique a conexão em Configurações.",
      );
    if (
      db
        .prepare(`SELECT 1 FROM ${publishedJobsSource(db)} WHERE tenant=? AND campaign=? AND contact=? AND mode='ses-test'`)
        .get(req.tenant, c.id, contact.id)
    )
      throw fail(
        409,
        "Este rascunho já teve um teste solicitado. Confira a Caixa de teste.",
      );
    const checks = checkCampaign(
      c,
      [contact],
      JSON.parse(req.user.settings),
      providerFor(req.user),
    ).checks.filter(
      (check) =>
        ![
          "Público com consentimento",
          "Endereço postal da empresa",
          "Provedor e remetente configurados",
        ].includes(check.label),
    );
    if (
      !checks.every((check) => check.ok) ||
      c.senderEmail !== providerFor(req.user).sender
    )
      throw fail(
        400,
        "Revise assunto, conteúdo, links e remetente antes do teste.",
      );
    if (!emailProvider.canSendNow() || emailProvider.remaining() < 1)
      throw fail(
        429,
        "Aguarde a disponibilidade da cota e da taxa do SES antes de enviar.",
      );
    assertSendingAllowed();
    if (operationRuntime) {
      const work = v2HttpWork.get(req);
      if (!work) throw fail(503, "Operação indisponível.");
      let result;
      try { result = await work.sendTest({ campaignId: c.id, confirmName }); }
      catch { throw fail(503, "Teste indisponível ou requer reconciliação."); }
      if (result.status !== "accepted") throw fail(502, "Não foi possível confirmar o teste. Consulte a Caixa de teste antes de tentar novamente.");
      const saved = db.prepare(`SELECT id,email,status FROM ${publishedJobsSource(db)} WHERE tenant=? AND campaign=? AND contact=? AND mode='ses-test'`).get(req.tenant, c.id, contact.id);
      if (!saved || saved.status !== "accepted") throw fail(503, "Resultado requer reconciliação.");
      return res.status(201).json({ id: saved.id, status: "accepted", email: saved.email });
    }
    const id = randomUUID(),
      token = randomBytes(32).toString("hex");
    const job = {
      id,
      tenant: req.tenant,
      campaign: c.id,
      contact: contact.id,
      email: emailProvider.owner,
      status: "processing",
      mode: "ses-test",
      subject: `[TESTE INTERNO] ${c.subject}`,
      html: renderEmail(
        c,
        contact,
        JSON.parse(req.user.settings),
        `${appUrl}/u/${token}`,
        { internalTest: true },
      ),
      sender: JSON.stringify({ name: c.senderName, address: c.senderEmail }),
      reply_to: c.replyTo,
      token,
      created: new Date().toISOString(),
    };
    db.prepare(
      "INSERT INTO jobs (id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      ...[
        "id",
        "tenant",
        "campaign",
        "contact",
        "email",
        "status",
        "mode",
        "html",
        "subject",
        "sender",
        "reply_to",
        "token",
        "created",
      ].map((key) => job[key]),
    );
    try {
      const messageId = await emailProvider.send(job);
      db.prepare(
        "UPDATE jobs SET status='accepted',provider_id=? WHERE id=?",
      ).run(messageId, id);
      res.status(201).json({ id, status: "accepted", email: job.email });
    } catch {
      db.prepare("UPDATE jobs SET status='failed',error=? WHERE id=?").run(
        "Resultado do teste incerto. Verifique o provedor antes de reenviar.",
        id,
      );
      throw fail(
        502,
        "Não foi possível confirmar o teste. Consulte a Caixa de teste antes de tentar novamente.",
      );
    }
  }));
  function enqueue(req, campaign, mode, schedule) {
    if (schedule) schedule.assertGuard();
    db.exec("BEGIN IMMEDIATE");
    try {
    let intent;
    if (schedule) {
      schedule.assertGuard();
      intent = db.prepare("SELECT * FROM campaign_schedule_intents WHERE id=? AND tenant=? AND campaign=?").get(schedule.id, req.tenant, campaign.id);
      if (!intent || intent.mode !== mode || intent.actor !== req.user.id) throw fail(409, "Intenção de agendamento indisponível.");
      requireConsistentScheduleAudit(db, intent);
      if (db.prepare("SELECT 1 FROM campaign_schedule_audit WHERE intent_id=? AND action='cancel'").get(intent.id)) throw fail(409, "Intenção cancelada.");
      const previous = db.prepare("SELECT * FROM campaign_schedule_materializations WHERE intent_id=?").get(intent.id);
      if (previous) {
        if (previous.tenant !== req.tenant || previous.campaign !== campaign.id || previous.revision !== intent.revision || previous.mode !== mode) throw fail(409, "Materialização inconsistente.");
        schedule.assertGuard(); db.exec("COMMIT"); return { queued: previous.job_count, mode, idempotent: true };
      }
      // An existing automatic attempt may have crossed an unknown boundary.
      // Its immutable record is not a capability to materialize again.
      if (db.prepare("SELECT 1 FROM campaign_schedule_auto_attempts WHERE intent_id=?").get(intent.id)) throw fail(409, "Tentativa de agendamento exige reconciliação.");
      if (!Number.isFinite(Date.parse(intent.due_at)) || Date.parse(intent.due_at) > Date.now()) throw fail(409, "Intenção ainda não está no horário.");
    }
    if (maintenanceActive(db)) throw fail(503, "Posta em manutenção.");
    // Provider checks can await network I/O. Never enqueue from a stale draft.
    const latest = owned(req, "campaigns", campaign.id);
    if (JSON.stringify(latest) !== JSON.stringify(campaign))
      throw fail(
        409,
        "A campanha mudou durante a revisão. Atualize antes de enviar.",
      );
    campaign = latest;
    if (!["draft", "scheduled"].includes(campaign.status))
      throw fail(409, "Esta campanha já foi processada.");
    const approval = mode === "local" ? null : requireCampaignApproval(store, { tenant: req.tenant, campaign: campaign.id, ...(intent ? { revision: intent.revision } : {}) });
    // An automatic attempt may still be in flight after its intent was
    // cancelled; missing history cannot establish that no attempt exists.
    if (mode !== "local") {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='campaign_schedule_auto_attempts'").get())
        throw fail(503, "Histórico de tentativas indisponível; envio bloqueado.");
      if (db.prepare("SELECT 1 FROM campaign_schedule_auto_attempts WHERE tenant=? AND campaign=? LIMIT 1").get(req.tenant, campaign.id))
        throw fail(409, "Tentativa de agendamento exige reconciliação antes do envio.");
    }
    const consentPurpose = approval?.window?.purpose;
    if (approval && (typeof consentPurpose !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(consentPurpose)))
      throw fail(409, "A finalidade aprovada deve ser o identificador exato do consentimento (até 128 letras, números, ponto, sublinhado, dois-pontos ou hífen). Crie uma nova revisão.");
    if (approval && db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('intake_job_consent','intake_revision_purpose')").get().n !== 2)
      throw fail(409, "Registro de consentimento indisponível; atualize o banco antes de enviar.");
    const settings = JSON.parse(db.prepare("SELECT settings FROM tenants WHERE id=?").get(req.tenant).settings),
      contacts = store.contacts(req.tenant);
    const review = checkCampaign(
      campaign,
      contacts,
      settings,
      providerFor(req.user),
    );
    const checks =
      mode === "local"
        ? review.checks.filter(
            (c) => c.label !== "Provedor e remetente configurados",
          )
        : review.checks;
    if (!checks.every((c) => c.ok))
      throw fail(
        400,
        checks
          .filter((c) => !c.ok)
          .map((c) => c.label)
          .join(" · "),
      );
    const suppressedEmails = new Set(db.prepare("SELECT email FROM suppressions WHERE tenant=?").all(req.tenant).map(({ email }) => email.toLowerCase()));
    const eligible = eligibleContacts(campaign, contacts).filter((contact) => !suppressedEmails.has(contact.email.toLowerCase()));
    if (approval) {
      const mapped = db.prepare("SELECT tenant,campaign,purpose_id FROM intake_revision_purpose WHERE revision=?").get(approval.id);
      if (mapped && (mapped.tenant !== req.tenant || mapped.campaign !== campaign.id || mapped.purpose_id !== consentPurpose)) throw fail(409, "Finalidade de revisão inconsistente.");
      if (!mapped) db.prepare("INSERT INTO intake_revision_purpose(revision,tenant,campaign,purpose_id) VALUES(?,?,?,?)").run(approval.id, req.tenant, campaign.id, consentPurpose);
      const hasConsent = db.prepare("SELECT 1 FROM intake_subscription_epochs WHERE tenant=? AND contact=? AND purpose_id=? AND current=1");
      if (eligible.some(contact => !hasConsent.get(req.tenant, contact.id, consentPurpose)))
        throw fail(409, "Há destinatários sem consentimento explícito vigente para a finalidade aprovada; revise o público.");
    }
    // An existing job means this campaign has already been materialized, or
    // needs reconciliation. Silently ignoring conflicts can leave a partial
    // queue while reporting the entire audience as queued.
    if (db.prepare("SELECT 1 FROM jobs WHERE tenant=? AND campaign=? AND mode=? AND NOT (mode='local' AND status='preview') LIMIT 1").get(req.tenant, campaign.id, mode))
      throw fail(409, "Já existem mensagens desta campanha; reconcilie a fila antes de continuar.");
    if (mode === "ses") {
      const queued = db
        .prepare(`SELECT COUNT(*) AS n FROM ${publishedJobsSource(db)} WHERE mode='ses' AND status IN ('queued','processing')`)
        .get().n;
      if (eligible.length + queued > emailProvider.remaining())
        throw fail(
          400,
          "A campanha ultrapassa a cota SES disponível, incluindo mensagens já na fila.",
        );
    }
      const insertJob = db.prepare(
        "INSERT INTO jobs (id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
      );
      for (const contact of eligible) {
        const token = randomBytes(32).toString("hex");
        const jobId = randomUUID();
        const created = new Date();
        const job = {
          id: jobId, tenant: req.tenant, campaign: campaign.id, contact: contact.id,
          email: contact.email, status: "queued", mode,
          html: renderEmail(campaign, contact, settings, `${appUrl}/u/${token}`),
          subject: campaign.subject,
          sender: JSON.stringify({
            name: campaign.senderName,
            address: campaign.senderEmail,
          }),
          reply_to: campaign.replyTo, token, created: created.toISOString(),
        };
        if (approval) {
          insertBoundCampaignJob(db, { job, purpose: consentPurpose, now: created });
          db.prepare("INSERT INTO campaign_job_approvals(job,tenant,campaign,revision) VALUES(?,?,?,?)").run(jobId, req.tenant, campaign.id, approval.id);
        } else insertJob.run(...[job.id,job.tenant,job.campaign,job.contact,job.email,job.status,job.mode,job.html,job.subject,job.sender,job.reply_to,job.token,job.created]);
      }
      store.save(
        req.tenant,
        "campaigns",
        { ...campaign, status: "queued", scheduledAt: null, sendMode: mode, ...(approval ? { approvalRevision: approval.id } : {}) },
        campaign.id,
      );
      if (intent) {
        db.prepare("INSERT INTO campaign_schedule_materializations(intent_id,tenant,campaign,revision,mode,job_count,created_at) VALUES(?,?,?,?,?,?,?)").run(intent.id, req.tenant, campaign.id, intent.revision, mode, eligible.length, new Date().toISOString());
        // Reconcile after the potentially long materialization loop; neither a
        // previously valid window nor a previously held authority can grant
        // permission to commit once it has expired or been lost.
        const confirmed = requireCampaignApproval(store, { tenant: req.tenant, campaign: campaign.id, revision: intent.revision });
        schedule.assertGuard();
        assertSendingAllowed();
        if (emailProvider.mode !== mode || !providerFor(req.user).ready) throw fail(503, "Provedor indisponível.");
        if (mode === "ses" && db.prepare(`SELECT COUNT(*) AS n FROM ${publishedJobsSource(db)} WHERE mode='ses' AND status IN ('queued','processing')`).get().n > emailProvider.remaining()) throw fail(409, "Cota do provedor indisponível.");
        const commitTime = Date.now();
        if (!Number.isSafeInteger(commitTime) || commitTime < Date.parse(intent.due_at) || commitTime < Date.parse(confirmed.window.windowStart) || commitTime >= Date.parse(confirmed.window.windowEnd)) throw fail(409, "Janela de agendamento indisponível.");
      }
      if (mode !== "local" && !intent) {
        // A large audience can take long enough for the approval to expire
        // after the initial check. Revalidate inside this transaction and
        // check the clock again after rebuilding the snapshot, just before
        // commit; failure rolls back all jobs and the campaign transition.
        const confirmed = requireCampaignApproval(store, { tenant: req.tenant, campaign: campaign.id, revision: approval.id });
        assertSendingAllowed();
        const commitTime = Date.now();
        if (!Number.isSafeInteger(commitTime) || commitTime < Date.parse(confirmed.window.windowStart) || commitTime >= Date.parse(confirmed.window.windowEnd)) throw fail(409, "Janela de aprovação indisponível.");
      }
      db.exec("COMMIT");
    return { queued: eligible.length, mode };
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  app.post("/api/campaigns/:id/simulate", (req, res) => {
    res.json(enqueue(req, owned(req, "campaigns", req.params.id), "local"));
  });
  app.post("/api/campaigns/:id/send", tracked(async (req, res) => {
    const c = owned(req, "campaigns", req.params.id);
    if (req.body.confirmName !== c.name)
      throw fail(400, "Confirme o nome exato da campanha.");
    assertSendingAllowed();
    if (emailProvider.mode === "ses" && providerFor(req.user).canCheck)
      await emailProvider.refresh();
    if (!providerFor(req.user).ready)
      throw fail(
        403,
        "Envio real indisponível. Revise o provedor e o remetente nas configurações.",
      );
    res.json(enqueue(req, c, emailProvider.mode));
  }));
  function queueState(req, campaign, status, reason = "") {
    return store.save(
      req.tenant,
      "campaigns",
      {
        ...campaign,
        status,
        queueRevision: (campaign.queueRevision || 0) + 1,
        pauseReason: reason,
        queueUpdatedAt: new Date().toISOString(),
        queueUpdatedBy: req.user.id,
        ...(status === "cancelled" ? { scheduledAt: null } : {}),
      },
      campaign.id,
    );
  }
  const confirmCampaign = (req, campaign) => {
    const { confirmName } = z
      .object({ confirmName: z.string() })
      .strict()
      .parse(req.body);
    if (confirmName !== campaign.name)
      throw fail(400, "Confirme o nome exato da campanha.");
  };
  app.post("/api/campaigns/:id/pause", (req, res) => {
    const campaign = owned(req, "campaigns", req.params.id);
    if (campaign.status === "paused") return res.json(campaign);
    if (campaign.status !== "queued")
      throw fail(409, "Somente campanhas na fila podem ser pausadas.");
    res.json(queueState(req, campaign, "paused", "Pausada pelo proprietário."));
  });
  app.post("/api/campaigns/:id/resume", tracked(async (req, res) => {
    const campaign = owned(req, "campaigns", req.params.id);
    confirmCampaign(req, campaign);
    if (campaign.status === "queued") {
      if (operationRuntime && campaign.sendMode !== "local" && db.prepare("SELECT 1 FROM maintenance_send_attempts WHERE state IN ('prepared','uncertain') LIMIT 1").get())
        throw fail(409, "Há tentativa de envio pendente de reconciliação.");
      return res.json(campaign);
    }
    if (campaign.status !== "paused")
      throw fail(409, "Somente campanhas pausadas podem ser retomadas.");
    if (campaign.sendMode !== "local") {
      assertSendingAllowed();
      if (campaign.sendMode !== emailProvider.mode)
        throw fail(403, "Restaure o provedor original antes de retomar.");
      if (emailProvider.mode === "ses" && providerFor(req.user).canCheck)
        await emailProvider.refresh();
      if (!providerFor(req.user).ready)
        throw fail(403, "Envio indisponível. A campanha permanece pausada.");
    }
    const currentCampaign = owned(req, "campaigns", campaign.id);
    if (
      currentCampaign.status !== "paused" ||
      (currentCampaign.queueRevision || 0) !== (campaign.queueRevision || 0)
    )
      throw fail(
        409,
        "A fila mudou durante a revisão. Atualize antes de retomar.",
      );
    if (currentCampaign.sendMode !== "local") {
      if (!currentCampaign.approvalRevision) throw fail(409, "Fila sem aprovação vinculada.");
      requireCampaignApproval(store, { tenant: req.tenant, campaign: campaign.id, revision: currentCampaign.approvalRevision });
      assertSendingAllowed();
    }
    if (operationRuntime && currentCampaign.sendMode !== "local") {
      // Check and update under one SQLite write transaction. An unresolved V2
      // attempt anywhere blocks new sends, including across campaigns.
      db.exec("BEGIN IMMEDIATE");
      try {
        const latest = owned(req, "campaigns", campaign.id);
        if (latest.status !== "paused" || (latest.queueRevision || 0) !== (campaign.queueRevision || 0)) throw fail(409, "A fila mudou durante a revisão. Atualize antes de retomar.");
        if (db.prepare("SELECT 1 FROM maintenance_send_attempts WHERE state IN ('prepared','uncertain') LIMIT 1").get()) throw fail(409, "Há tentativa de envio pendente de reconciliação.");
        if (!latest.approvalRevision) throw fail(409, "Fila sem aprovação vinculada.");
        requireCampaignApproval(store, { tenant: req.tenant, campaign: campaign.id, revision: latest.approvalRevision });
        assertSendingAllowed();
        const updated = queueState(req, latest, "queued");
        db.exec("COMMIT");
        return res.json(updated);
      } catch (error) { if (db.isTransaction) db.exec("ROLLBACK"); throw error; }
    }
    // Resume existing pending jobs only. Accepted/failed jobs are never recreated.
    res.json(queueState(req, currentCampaign, "queued"));
  }));
  app.post("/api/campaigns/:id/cancel", (req, res) => {
    const campaign = owned(req, "campaigns", req.params.id);
    confirmCampaign(req, campaign);
    if (campaign.status === "cancelled") return res.json(campaign);
    if (!["scheduled", "queued", "paused"].includes(campaign.status))
      throw fail(
        409,
        "Somente campanhas agendadas, na fila ou pausadas podem ser canceladas.",
      );
    db.exec("BEGIN");
    try {
      cancelPublishedJobs(db, req.tenant, campaign.id);
      const saved = queueState(req, campaign, "cancelled");
      db.exec("COMMIT");
      res.json(saved);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
  // These authenticated records are intentions only. No scheduler or provider
  // consumes them; the safety gate remains closed for every created record.
  const scheduleOperationPayload = z.discriminatedUnion("action", [
    z.object({action:z.literal("create"),revision:z.string().min(1).max(512),dueAt:z.string().min(1).max(100),mode:z.enum(["ses","smtp"])}).strict(),
    z.object({action:z.literal("cancel"),intentId:z.string().min(1).max(512)}).strict(),
  ]);
  const operationScope = req => ({tenant:req.tenant,actor:req.user.id,campaign:req.params.id,operationId:req.params.operationId});
  app.get("/api/campaigns/:id/schedule-operations/:operationId", (req,res) => {
    owned(req,"campaigns",req.params.id);
    res.json(inspectScheduleOperation(store,operationScope(req)));
  });
  app.post("/api/campaigns/:id/schedule-operations/:operationId", (req,res) => {
    owned(req,"campaigns",req.params.id);
    res.json(executeScheduleOperation(store,{...operationScope(req),payload:scheduleOperationPayload.parse(req.body)}));
  });
  app.post("/api/campaigns/:id/schedule-operations/:operationId/close", (req,res) => {
    owned(req,"campaigns",req.params.id);
    res.json(closeScheduleOperation(store,{...operationScope(req),payload:scheduleOperationPayload.parse(req.body)}));
  });
  app.get("/api/campaigns/:id/schedule-intents", (req, res) => {
    owned(req, "campaigns", req.params.id);
    res.json(listRealScheduleIntents(store, { tenant: req.tenant, campaign: req.params.id }));
  });
  // Old requests cannot bypass operation tombstones during the transition.
  for (const path of ["/api/campaigns/:id/schedule-intents", "/api/campaigns/:id/schedule-intents/:intentId/cancel"]) {
    app.post(path, (req, res) => {
      owned(req, "campaigns", req.params.id);
      res.status(410).json({ error: "Esta operação foi descontinuada. Atualize o Posta para reconciliar o pedido com segurança." });
    });
  }
  app.post("/api/campaigns/:id/schedule", (req, res) => {
    const c = owned(req, "campaigns", req.params.id);
    if (c.status !== "draft")
      throw fail(409, "Somente rascunhos podem ser agendados.");
    const { date } = z
      .object({ date: z.string().datetime({ offset: true }) })
      .parse(req.body);
    if (Date.parse(date) < Date.now() + 60000)
      throw fail(400, "Escolha um horário pelo menos um minuto no futuro.");
    const review = checkCampaign(
      c,
      store.contacts(req.tenant),
      JSON.parse(req.user.settings),
      providerFor(req.user),
    );
    if (
      !review.checks
        .filter((x) => x.label !== "Provedor e remetente configurados")
        .every((x) => x.ok)
    )
      throw fail(400, "Complete a campanha antes de agendar.");
    res.json(
      store.save(
        req.tenant,
        "campaigns",
        { ...c, status: "scheduled", scheduledAt: date, sendMode: "local" },
        c.id,
      ),
    );
  });
  app.get("/api/inbox/:id", (req, res) => {
    const item = db
      .prepare(`SELECT * FROM ${publishedJobsSource(db)} WHERE tenant=? AND id=?`)
      .get(req.tenant, req.params.id);
    if (!item) throw fail(404, "Mensagem não encontrada.");
    res.json(item);
  });
  app.post("/api/automations", (req, res) => {
    const data = z
      .object({
        name: z.string().trim().min(1).max(100),
        trigger: z.enum(["contact_added", "tag_added"]),
        tag: z.string().max(80),
        steps: z
          .array(
            z.object({
              type: z.enum(["wait", "email"]),
              value: z.string().min(1).max(200),
            }),
          )
          .min(1)
          .max(20),
      })
      .parse(req.body);
    res.status(201).json(
      store.save(req.tenant, "automations", {
        ...data,
        status: "draft",
        runs: 0,
      }),
    );
  });
  app.post("/api/automations/:id/simulate", (req, res) => {
    const a = owned(req, "automations", req.params.id);
    const trace = [
      {
        event: "Gatilho recebido",
        detail:
          a.trigger === "contact_added"
            ? "Contato adicionado à lista"
            : "Tag adicionada ao contato",
      },
      ...a.steps.map((s) => ({
        event: s.type === "wait" ? "Espera simulada" : "Email planejado",
        detail: s.value,
      })),
      { event: "Simulação concluída", detail: "Nenhum email foi enviado." },
    ];
    store.save(req.tenant, "automations", { ...a, runs: a.runs + 1 }, a.id);
    res.json({ trace });
  });
  app.delete("/api/:kind/:id", (req, res) => {
    const kind = z
      .enum(["segments", "templates", "automations", "campaigns"])
      .parse(req.params.kind);
    const entity = owned(req, kind, req.params.id);
    if (kind === "campaigns" && !["draft", "scheduled"].includes(entity.status))
      throw fail(409, "Campanhas processadas são preservadas no histórico.");
    db.prepare("DELETE FROM entities WHERE tenant=? AND kind=? AND id=?").run(
      req.tenant,
      kind,
      entity.id,
    );
    res.json({ ok: true });
  });
  const unsubscribePage = (message, form = "") =>
    `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Preferências de email · Posta</title><body><main><h1>Preferências de email</h1><p>${message}</p>${form}</main></body></html>`;
  app.get("/u/:token", (req, res) => {
    const job = db
      .prepare(`SELECT * FROM ${publishedJobsSource(db)} WHERE token=? AND mode IN ('smtp','ses','ses-test')`)
      .get(req.params.token);
    if (!job)
      return res.status(404).send(unsubscribePage("Link não encontrado."));
    res.send(
      unsubscribePage(
        "Deseja deixar de receber estes emails?",
        `<form method="post"><button type="submit">Confirmar cancelamento de inscrição</button></form>`,
      ),
    );
  });
  app.post("/u/:token", (req, res) => {
    try { validateManualConfirmation(req.headers["content-type"], req.body); }
    catch (error) { if (error instanceof InvalidIntakeRequest) return res.sendStatus(400); throw error; }
    if (req.aborted || res.destroyed || res.writableEnded) return;
    if (!suppressFromDirectLink(db, { token: req.params.token, now: new Date() }))
      return res.status(404).send(unsubscribePage("Link não encontrado."));
    res.send(
      unsubscribePage(
        "O endereço associado a este link foi descadastrado.",
      ),
    );
  });
  // RFC 8058 one-click endpoint: only the unguessable per-recipient token authorizes suppression.
  app.post(
    "/u/:token/one-click",
    tracked(async (req, res) => {
      try {
        await validateOneClick(req.headers["content-type"], req.body);
      } catch (error) {
        if (error instanceof InvalidIntakeRequest) return res.sendStatus(400);
        throw error;
      }
      if (req.aborted || res.destroyed || res.writableEnded) return;
      if (!suppressFromDirectLink(db, { token: req.params.token, now: new Date() })) return res.sendStatus(404);
      res.sendStatus(200);
    }),
  );
  const verifySns =
    options.verifySns ||
    createSnsVerifier({
      topicArn: env.SES_SNS_TOPIC_ARN,
      region: env.AWS_REGION || "us-east-2",
    });
  app.post(
    "/webhooks/ses",
    tracked(async (req, res) => {
      if (!env.SES_SNS_TOPIC_ARN) return res.sendStatus(503);
      let message;
      try {
        message = parseStrictJson(req.body, { maxBytes: SNS_HTTP_ENVELOPE_BYTES });
        if (!message || typeof message !== "object" || Array.isArray(message))
          return res.sendStatus(400);
      } catch {
        return res.sendStatus(400);
      }
      try {
        await verifySns(message);
      } catch (error) {
        return res.sendStatus(error instanceof InvalidSnsMessageError ? 403 : 503);
      }
      if (message.Type === "SubscriptionConfirmation") {
        try {
          db.prepare(
            "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          ).run(
            "sns_pending_confirmation",
            JSON.stringify({ topicArn: message.TopicArn, token: message.Token }),
          );
        } catch { return res.sendStatus(503); }
        return res.status(202).json({ pendingConfirmation: true });
      }
      try {
        const result = recordSesEvent(store, message);
        res.status(result.retry ? 503 : 200).json(result);
      } catch {
        // Once the SNS envelope has been authenticated, an unrecognized or
        // malformed SES payload may still contain feedback we must preserve.
        // A 4xx would stop SNS retries; never claim permanent rejection here.
        res.sendStatus(503);
      }
    }),
  );
  // Public routes verify per-recipient tokens or SNS signatures. AWS credentials remain server-only.
  let processing = false;
  // Automatic real scheduling remains closed: a process-local observation of
  // a missing authority cannot prevent another process from sending later.
  // A durable, externally fenced decision is required before enabling it.
  async function tick() {
    if (processing || startedInMaintenance) return;
    const release = operationRuntime ? null : acquireOperation(db, "worker");
    if (!operationRuntime && !release) return;
    processing = true;
    const work = async () => {
      if (maintenanceActive(db)) return;
      for (const tenant of db.prepare("SELECT * FROM tenants").all())
        for (const c of store
          .list(tenant.id, "campaigns")
          .filter(
            (c) =>
              c.status === "scheduled" &&
              // This scheduler materializes local simulations only. An
              // unknown or real mode must remain untouched until the real
              // scheduler has independently revalidated its approval and
              // gates; converting it to `local` would hide its intent.
              c.sendMode === "local" &&
              Date.parse(c.scheduledAt) <= Date.now(),
          )) {
          try {
            enqueue(
              {
                tenant: tenant.id,
                user: { settings: tenant.settings, demo: tenant.demo },
              },
              c,
              "local",
            );
          } catch (e) {
            store.save(
              tenant.id,
              "campaigns",
              { ...c, status: "failed", error: e.message },
              c.id,
            );
          }
        }
      const jobs = db
        .prepare(`SELECT j.* FROM ${publishedJobsSource(db)} j JOIN entities c ON c.id=j.campaign AND c.tenant=j.tenant AND c.kind='campaigns' WHERE j.status='queued' AND (${effectiveCampaignStatusSQL(db)})='queued' ORDER BY j.created,j.id LIMIT 20`)
        .all();
      let sesProcessed = false,
        sesRefreshed = false;
      for (const job of jobs) {
        if (maintenanceActive(db)) break;
        const stillPending = () =>
          store.get(job.tenant, "campaigns", job.campaign)?.status ===
            "queued" &&
          db
            .prepare(`SELECT status FROM ${publishedJobsSource(db)} WHERE tenant=? AND id=?`)
            .get(job.tenant, job.id)?.status === "queued";
        const pauseUnavailable = () => {
          const campaign = store.get(job.tenant, "campaigns", job.campaign);
          if (campaign?.status === "queued")
            store.save(
              job.tenant,
              "campaigns",
              {
                ...campaign,
                status: "paused",
                pauseReason:
                  "Envio indisponível. Confira o provedor e retome manualmente.",
                queueRevision: (campaign.queueRevision || 0) + 1,
                queueUpdatedAt: new Date().toISOString(),
                queueUpdatedBy: null,
              },
              campaign.id,
            );
        };
        if (!stillPending()) continue;
        if (job.mode !== "local") {
          try { assertSendingAllowed(); }
          catch { pauseUnavailable(); continue; }
        }
        if (
          job.mode !== "local" &&
          (env.SEND_ENABLED !== "true" || job.mode !== emailProvider.mode)
        ) {
          pauseUnavailable();
          continue;
        }
        let contact = db
          .prepare("SELECT * FROM contacts WHERE tenant=? AND id=?")
          .get(job.tenant, job.contact);
        const suppressed = db
          .prepare("SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE")
          .get(job.tenant, job.email);
        if (
          !contact ||
          contact.status !== "subscribed" ||
          !contact.consent ||
          suppressed
        ) {
          db.prepare("UPDATE jobs SET status='suppressed' WHERE id=?").run(
            job.id,
          );
          continue;
        }
        if (job.mode === "local") {
          db.prepare("UPDATE jobs SET status='simulated' WHERE id=?").run(
            job.id,
          );
          continue;
        }
        const tenant = db
          .prepare("SELECT demo FROM tenants WHERE id=?")
          .get(job.tenant);
        const owner = db
          .prepare(
            "SELECT email FROM users WHERE tenant=? AND email=? COLLATE NOCASE",
          )
          .get(job.tenant, emailProvider.owner);
        if (job.mode === "ses") {
          if (
            !sesRefreshed &&
            !providerFor({ email: owner?.email, demo: tenant?.demo }).ready
          ) {
            await emailProvider.refresh();
            sesRefreshed = true;
          }
          if (
            providerFor({ email: owner?.email, demo: tenant?.demo }).ready &&
            (!emailProvider.canSendNow() ||
              sesProcessed ||
              emailProvider.remaining() < 1)
          )
            continue;
        }
        if (
          job.mode !== emailProvider.mode ||
          !providerFor({ email: owner?.email, demo: tenant?.demo }).ready
        ) {
          pauseUnavailable();
          continue;
        }
        try { assertSendingAllowed(); }
        catch { pauseUnavailable(); continue; }
        // A pause/cancel/unsubscribe may arrive while refreshing SES diagnostics.
        if (!stillPending()) continue;
        contact = db
          .prepare("SELECT * FROM contacts WHERE tenant=? AND id=?")
          .get(job.tenant, job.contact);
        if (
          !contact ||
          contact.email !== job.email ||
          contact.status !== "subscribed" ||
          !contact.consent ||
          db
            .prepare("SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE")
            .get(job.tenant, job.email)
        ) {
          db.prepare(
            "UPDATE jobs SET status='suppressed' WHERE id=? AND status IN ('queued','staged')",
          ).run(job.id);
          continue;
        }
        if (operationRuntime) {
          try {
            if (job.mode === "ses") sesProcessed = true;
            await operationRuntime.runWorker({ tenant: job.tenant, jobId: job.id });
          } catch { pauseUnavailable(); }
          continue;
        }
        let claimed;
        db.exec("BEGIN IMMEDIATE");
        try {
          if (maintenanceActive(db)) throw fail(503, "Posta em manutenção.");
          const campaign = store.get(job.tenant, "campaigns", job.campaign);
          if (!campaign?.approvalRevision || !stillPending()) throw fail(409, "Fila sem aprovação vinculada.");
          requireApprovedJob(store, { tenant: job.tenant, campaign: job.campaign, job: job.id, revision: campaign.approvalRevision, status: "queued", appUrl });
          const currentContact = db.prepare("SELECT email,status,consent FROM contacts WHERE tenant=? AND id=?").get(job.tenant, job.contact);
          if (!currentContact || currentContact.email !== job.email || currentContact.status !== "subscribed" || !currentContact.consent || db.prepare("SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE").get(job.tenant, job.email)) throw fail(409, "Destinatário não elegível.");
          claimed = claimPublishedJob(db, job.tenant, job.id);
          db.exec("COMMIT");
        } catch {
          db.exec("ROLLBACK");
          pauseUnavailable();
          continue;
        }
        if (!claimed.changes) continue;
        try {
          const revision = store.get(job.tenant, "campaigns", job.campaign)?.approvalRevision;
          if (!revision) throw fail(409, "Fila sem aprovação vinculada.");
          requireApprovedJob(store, { tenant: job.tenant, campaign: job.campaign, job: job.id, revision, status: "processing", appUrl });
        } catch {
          db.prepare(`UPDATE jobs SET status=CASE WHEN EXISTS(SELECT 1 FROM entities c WHERE c.tenant=jobs.tenant AND c.id=jobs.campaign AND c.kind='campaigns' AND (${effectiveCampaignStatusSQL(db)})='cancelled') THEN 'cancelled' ELSE 'queued' END WHERE tenant=? AND id=? AND status='processing'`).run(job.tenant, job.id);
          pauseUnavailable();
          continue;
        }
        try {
          if (job.mode === "ses") sesProcessed = true;
          const messageId = await emailProvider.send(job);
          db.prepare(
            "UPDATE jobs SET status='accepted',provider_id=? WHERE id=?",
          ).run(messageId, job.id);
        } catch {
          db.prepare("UPDATE jobs SET status='failed',error=? WHERE id=?").run(
            "Falha ou resultado de envio incerto. Verifique o provedor antes de reenviar.",
            job.id,
          );
        }
      }
      for (const tenant of db.prepare("SELECT id FROM tenants").all())
        for (const c of store
          .list(tenant.id, "campaigns")
          .filter((c) => ["queued", "paused"].includes(c.status))) {
          const statuses = db
            .prepare(`SELECT status FROM ${publishedJobsSource(db)} WHERE tenant=? AND campaign=?`)
            .all(tenant.id, c.id)
            .map((j) => j.status);
          if (operationRuntime && c.sendMode !== "local" && db.prepare(`SELECT 1 FROM maintenance_send_attempts a
            JOIN ${publishedJobsSource(db)} j ON j.id=a.job_id AND j.tenant=a.tenant_id
            WHERE j.tenant=? AND j.campaign=? AND a.state IN ('prepared','uncertain') LIMIT 1`).get(tenant.id, c.id)) {
            const reason = "Resultado de envio incerto. Reconcilie a tentativa antes de retomar.";
            if (c.status !== "paused" || c.pauseReason !== reason) store.save(tenant.id, "campaigns", {
              ...c, status: "paused", pauseReason: reason, queueRevision: (c.queueRevision || 0) + 1,
              queueUpdatedAt: new Date().toISOString(), queueUpdatedBy: null,
            }, c.id);
            continue;
          }
          if (
            statuses.length &&
            !statuses.some((s) => ["queued", "processing"].includes(s))
          )
            store.save(
              tenant.id,
              "campaigns",
              {
                ...c,
                pauseReason: "",
                status: statuses.includes("failed")
                  ? "failed"
                  : statuses.every((s) => s === "suppressed")
                    ? "suppressed"
                    : c.sendMode === "local"
                      ? "simulated"
                      : "sent",
                sentAt: new Date().toISOString(),
              },
              c.id,
            );
        }
    };
    try {
      if (operationRuntime) await operationRuntime.withWorkerWork(work);
      else await work();
    } finally {
      processing = false;
      release?.();
    }
  }
  // Internal scheduler entry point: no HTTP route or automatic invocation. It
  // creates jobs only; the worker and provider retain their separate gates.
  async function materializeScheduleIntent(tenant, intentId) {
    if (!operationRuntime || env.SEND_ENABLED !== "true" || startedInMaintenance || typeof operationRuntime.withScheduleWork !== "function" || typeof tenant !== "string" || typeof intentId !== "string") throw fail(503, "Agendamento indisponível.");
    assertSendingAllowed();
    const intent = db.prepare("SELECT * FROM campaign_schedule_intents WHERE tenant=? AND id=?").get(tenant, intentId);
    if (!intent || intent.mode !== emailProvider?.mode) throw fail(409, "Intenção ou provedor indisponível.");
    const user = db.prepare("SELECT u.id,u.email,t.demo,t.settings FROM users u JOIN tenants t ON t.id=u.tenant WHERE u.id=? AND u.tenant=?").get(intent.actor, tenant);
    const campaign = store.get(tenant, "campaigns", intent.campaign);
    if (!user || !campaign || user.demo || !providerFor(user).ready) throw fail(503, "Provedor ou proprietário indisponível.");
    return operationRuntime.withScheduleWork((assertGuard) => {
      assertSendingAllowed();
      if (!providerFor(user).ready || emailProvider.mode !== intent.mode) throw fail(503, "Provedor indisponível.");
      return enqueue({ tenant, user }, campaign, intent.mode, { id: intentId, assertGuard });
    }, tenant);
  }

  // A crash after provider acceptance can be ambiguous: never automatically retry it.
  if (!startedInMaintenance) {
    checkStartup();
    db.exec("BEGIN IMMEDIATE");
    try {
      checkStartup();
      const interruptedJobs = operationRuntime
        ? "UPDATE jobs SET status='failed',error=? WHERE status='processing' AND NOT EXISTS (SELECT 1 FROM maintenance_send_attempts a WHERE a.tenant_id=jobs.tenant AND a.job_id=jobs.id AND a.state IN ('prepared','uncertain'))"
        : "UPDATE jobs SET status='failed',error=? WHERE status='processing'";
      db.prepare(interruptedJobs)
        .run("Processamento interrompido. Verifique no provedor antes de reenviar.");
      // A restart never silently resumes real campaigns, including legacy queues.
      for (const tenant of db.prepare("SELECT id FROM tenants").all())
      for (const campaign of store.list(tenant.id, "campaigns")) {
      if (campaign.status === "queued" && campaign.sendMode !== "local") {
        checkStartup();
        store.save(
          tenant.id,
          "campaigns",
          {
            ...campaign,
            status: "paused",
            pauseReason:
              "Servidor reiniciado. Confira resultados incertos e retome os pendentes manualmente.",
            queueRevision: (campaign.queueRevision || 0) + 1,
            queueUpdatedAt: new Date().toISOString(),
            queueUpdatedBy: null,
          },
          campaign.id,
        );
      }
      }
      checkStartup();
      db.exec("COMMIT");
    } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
  }
  if (env.NODE_ENV === "production") {
    app.use(express.static(resolve("dist")));
    app.get("/{*path}", (_req, res) =>
      res.sendFile(resolve("dist/index.html")),
    );
  }
  app.use((error, _req, res, _next) => {
    if (error instanceof z.ZodError)
      return res.status(400).json({
        error: "Revise os campos informados.",
        details: error.issues.map((i) => ({
          field: i.path.join("."),
          message: i.message,
        })),
      });
    if (error.type === "entity.too.large")
      return res.status(413).json({ error: "Arquivo grande demais." });
    if (!error.status) console.error("Erro interno:", error.name);
    res.status(error.status || 500).json({
      error: error.status
        ? error.message
        : "Não foi possível concluir. Tente novamente.",
    });
  });
  if (startupRelease) { checkStartup(); startupRelease(); }
  return { app, store, tick, materializeScheduleIntent, startedInMaintenance };
}
