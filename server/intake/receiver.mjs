// Dedicated ingress HTTP boundary. There is deliberately no configurable
// coordinator and no successful acknowledgement until a real coordinator,
// token index and held fencing authority are implemented and composed.
// Never route public production traffic to this receiver in its current state.
import express from "express";
import { createServer } from "node:http";
import { MANUAL_UNSUBSCRIBE_UNCONFIRMED, InvalidIntakeRequest, validateManualConfirmation, validateOneClick } from "./protocol.mjs";
import { parseStrictJson } from "./strict-json.mjs";
import { InvalidSnsMessageError } from "../sns-verifier-core.mjs";
import { submitOperationalIngressStaging } from "./operational-ingress-staging-channel.mjs";
import { SNS_HTTP_ENVELOPE_BYTES } from "./sns-size-limits.mjs";

export function createIntakeServer({ headersTimeoutMs, bodyTimeoutMs } = {}) {
  return buildServer({ headersTimeoutMs, bodyTimeoutMs });
}

// Original opaque channel only. The receiver forwards original bytes and does
// not verify signatures, select tenant/context, or mint an acknowledgement.
// Deployment still requires the pinned supervisor receiver/FD32 variant.
export function createOperationalClosedIntakeServer({ channel, headersTimeoutMs, bodyTimeoutMs } = {}) {
  if(!channel || typeof channel !== 'object')throw new Error('intake channel unavailable');
  return buildServer({headersTimeoutMs,bodyTimeoutMs,stagingChannel:channel});
}

// Internal integration exercise only. Even if a coordinator reports a local
// commit, this boundary always returns 503: no real authority, continuous fence
// or source coverage is established yet. Never publish or route traffic here.
export function createExperimentalIntakeServer({ headersTimeoutMs, bodyTimeoutMs, coordinator } = {}) {
  if (typeof coordinator?.submitUnsubscribe !== "function" || typeof coordinator?.submitSns !== "function") throw new Error("intake coordinator unavailable");
  return buildServer({ headersTimeoutMs, bodyTimeoutMs, coordinator });
}

function buildServer({ headersTimeoutMs, bodyTimeoutMs, coordinator, stagingChannel }) {
  // Explicit settings are mandatory: no implicit production timeout policy.
  // The sum must fit Node's signed 32-bit millisecond timer range.
  if (!Number.isSafeInteger(headersTimeoutMs) || headersTimeoutMs < 1 || !Number.isSafeInteger(bodyTimeoutMs) || bodyTimeoutMs < 1 || headersTimeoutMs + bodyTimeoutMs > 2147483647) throw new Error("intake timeouts unavailable");
  const app = express();
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    res.set("X-Content-Type-Options", "nosniff");
    next();
  });
  app.use((req, res, next) => {
    // Node's requestTimeout is checked periodically, so enforce a separate
    // absolute deadline from receipt of headers until the request body ends.
    const timer = setTimeout(() => {
      if (req.readableEnded || res.writableEnded || res.destroyed) return;
      res.statusCode = 408;
      res.setHeader("Connection", "close");
      res.once("finish", () => req.destroy());
      res.end();
    }, bodyTimeoutMs);
    timer.unref();
    const clear = () => clearTimeout(timer);
    req.once("end", clear);
    req.once("aborted", clear);
    res.once("close", clear);
    next();
  });
  const raw = (limit) => express.raw({ type: () => true, limit, inflate: false });

  app.get("/u/:token", (_req, res) => res.sendStatus(503));
  app.post("/u/:token", raw("16kb"), async (req, res) => {
    if (res.writableEnded || res.destroyed) return;
    try { validateManualConfirmation(req.headers["content-type"], req.body); }
    catch (error) { if (!res.writableEnded && !res.destroyed) return res.sendStatus(error instanceof InvalidIntakeRequest ? 400 : 503); return; }
    if (stagingChannel) { try { await submitOperationalIngressStaging(stagingChannel, "unsubscribe", Buffer.from(req.params.token)); } catch {} }
    if (coordinator) { try { await coordinator.submitUnsubscribe(req.params.token); } catch {} }
    if (!res.writableEnded && !res.destroyed) {
      res.set("Content-Security-Policy", "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
      return res.status(503).send(MANUAL_UNSUBSCRIBE_UNCONFIRMED);
    }
  });
  app.post("/u/:token/one-click", raw("16kb"), async (req, res) => {
    if (res.writableEnded || res.destroyed) return;
    try { await validateOneClick(req.headers["content-type"], req.body); }
    catch (error) { if (!res.writableEnded && !res.destroyed) return res.sendStatus(error instanceof InvalidIntakeRequest ? 400 : 503); return; }
    if (res.writableEnded || res.destroyed) return;
    if (stagingChannel) { try { await submitOperationalIngressStaging(stagingChannel, "unsubscribe", Buffer.from(req.params.token)); } catch {} }
    if (coordinator) { try { await coordinator.submitUnsubscribe(req.params.token); } catch {} }
    // Valid syntax alone is not token authentication or durable acceptance.
    if (!res.writableEnded && !res.destroyed) return res.sendStatus(503);
  });
  app.post("/webhooks/ses", raw(SNS_HTTP_ENVELOPE_BYTES), async (req, res) => {
    if (!/^(?:text\/plain|application\/json)(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(req.headers["content-type"] || "")) return res.sendStatus(415);
    let envelope;
    try { envelope = parseStrictJson(req.body, { maxBytes: SNS_HTTP_ENVELOPE_BYTES }); } catch { return res.sendStatus(400); }
    if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return res.sendStatus(400);
    if (stagingChannel) {
      try { await submitOperationalIngressStaging(stagingChannel, "sns", req.body); } catch {}
    }
    if (coordinator) {
      try { await coordinator.submitSns(envelope); }
      catch (error) {
        if (error instanceof InvalidSnsMessageError && !res.writableEnded && !res.destroyed) return res.sendStatus(403);
      }
    }
    // No confirmation URL is visited. Even verified staging is not confirmed
    // durable processing or a global replay/send barrier.
    if (!res.writableEnded && !res.destroyed) return res.sendStatus(503);
  });
  app.use((_req, res) => res.sendStatus(404));
  app.use((error, _req, res, _next) => {
    if (res.headersSent) return;
    res.sendStatus(error?.type === "entity.too.large" ? 413 : error?.status === 415 ? 415 : 400);
  });
  // Header timeout is checked by Node's connection checker; set its interval
  // no greater than one second (or the configured timeout if shorter). This
  // bounds polling delay but does not guarantee an exact deadline under load.
  const server = createServer({ headersTimeout: headersTimeoutMs, requestTimeout: headersTimeoutMs + bodyTimeoutMs, connectionsCheckingInterval: Math.min(headersTimeoutMs, 1000) }, app);
  return server;
}
