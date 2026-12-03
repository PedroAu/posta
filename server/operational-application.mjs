// Dedicated application adapter. No database, authority or scope handles are
// imported here; the authenticated FD7 owner decides every domain operation.
import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { requestOperationalDomainOperation } from "./intake/operational-domain-channel.mjs";

export function createOperationalApplication({ channel, appUrl }) {
	const origin = new URL(appUrl).origin;
	if (
		origin !== appUrl ||
		!["https:", "http:"].includes(new URL(appUrl).protocol)
	)
		throw new Error("application configuration unavailable");
	const app = express();
	app.disable("x-powered-by");
	app.use(helmet());
	app.use(
		"/api",
		rateLimit({
			windowMs: 60000,
			limit: 300,
			standardHeaders: "draft-8",
			legacyHeaders: false,
		}),
	);
	app.use((req, res, next) => {
		res.set("Cache-Control", "no-store");
		if (
			!["GET", "HEAD", "OPTIONS"].includes(req.method) &&
			((req.headers.origin && req.headers.origin !== origin) ||
				(!req.headers.origin && req.headers["x-posta-request"] !== "1"))
		)
			return res.status(403).json({ error: "Origem inválida." });
		next();
	});
	app.use(express.json({ limit: "8kb", strict: true }));
	let queued = 0;
	let tail = Promise.resolve();
	const route = (operation) => async (req, res) => {
    const schedule = operation.startsWith("schedule.");
    const entity = schedule ? req.params.campaign : req.params.contact;
		if (queued >= 32)
			return res.status(503).json({ error: "Operação indisponível." });
		const operationId = req.params.operationId;
		if (
			!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
				operationId,
			) ||
			!/^[A-Za-z0-9._:-]{1,128}$/.test(entity)
		)
			return res.status(400).json({ error: "Operação inválida." });
		let session;
		try {
			const cookie = req.headers.cookie
				?.split(";")
				.map((value) => value.trim())
				.find((value) => value.startsWith("posta_session="));
			session = cookie
				? decodeURIComponent(cookie.slice("posta_session=".length))
				: "";
		} catch {
			return res.status(400).json({ error: "Sessão inválida." });
		}
		if (!session || Buffer.byteLength(session) > 4096)
			return res.status(401).json({ error: "Sessão indisponível." });
		const body = req.body ?? {};
		if (
			!body ||
			typeof body !== "object" ||
			Array.isArray(body) ||
			((operation === "consent.inspect" || operation === "consent.close" || operation === "schedule.inspect") && Object.keys(body).length)
		)
			return res.status(400).json({ error: "Operação inválida." });
		if (
			operation === "consent.submit" &&
			Object.keys(body).some(
				(key) => !["purpose", "evidence", "consentConfirmed"].includes(key),
			)
		)
			return res.status(400).json({ error: "Operação inválida." });
    if (schedule && operation !== "schedule.inspect") {
      const expected = body.action === "create" ? ["action", "revision", "dueAt", "mode"] : ["action", "intentId"];
      if (!["create", "cancel"].includes(body.action) || Object.keys(body).length !== expected.length || Object.keys(body).some(key=>!expected.includes(key))) return res.status(400).json({ error: "Operação inválida." });
    }
		const payload = schedule
      ? { campaign: entity, ...(operation === "schedule.inspect" ? {} : { request: body }) }
      : { ...body, contact: entity };
		queued += 1;
		const work = tail.then(() =>
			requestOperationalDomainOperation(channel, {
				operation,
				operationId,
				session,
				payload,
			}),
		);
		tail = work.catch(() => {});
		try {
			const result = await work;
			res.status(result.status).json(result.result);
		} catch {
			res.status(503).json({ error: "Operação indisponível." });
		} finally {
			queued -= 1;
		}
	};
	const path = "/api/contacts/:contact/consent-operations/:operationId";
	app.post(path, route("consent.submit"));
	app.get(path, route("consent.inspect"));
	app.post(`${path}/close`, route("consent.close"));
	const schedulePath = "/api/campaigns/:campaign/schedule-operations/:operationId";
  app.post(schedulePath, route("schedule.submit"));
  app.get(schedulePath, route("schedule.inspect"));
  app.post(`${schedulePath}/close`, route("schedule.close"));
  app.use("/api", (_req, res) =>
		res.status(503).json({ error: "Operação indisponível." }),
	);
	app.use((error, _req, res, _next) =>
		res
			.status(error.type === "entity.too.large" ? 413 : 400)
			.json({ error: "Pedido inválido." }),
	);
	return app;
}
