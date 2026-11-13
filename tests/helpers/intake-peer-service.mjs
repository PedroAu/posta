// Coordinator entry point ONLY for the disposable systemd test VM.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { privateIntakeFixture } from "./private-intake-fixture.mjs";
import { serveIntakePeer } from "../../server/intake/peer-channel.mjs";
import { bindPrivateIntakeSendFence, reconcilePrivateOrderedSpoolCommit } from "../../server/intake/private-async-spool.mjs";
import { createSnsVerifier } from "../../server/ses-events.mjs";

if (process.env.NODE_ENV !== "test") throw new Error("synthetic service unavailable");
const state = "/var/lib/posta-coordinator";
process.env.TMPDIR = state;
const metadata = join(state, "fixture.json");
const prior = existsSync(metadata) ? JSON.parse(readFileSync(metadata, "utf8")) : undefined;
const f = privateIntakeFixture({ ordered: true,
  resolveToken(token) {
    if (!["fixture-first", "fixture-interrupted"].includes(token)) throw Error("invalid fixture");
    return { deliveryId: token, reference: Buffer.from(token) };
  },
  verifySns: createSnsVerifier({ region: "us-east-2", topicArn: "arn:aws:sns:us-east-2:123456789012:fixture",
    fetchCertificate: async () => new Response(readFileSync("/opt/posta/current/tests/linux/fixture-sns.crt")) }),
  authorityFactory(_genesis, authority) {
    return { ...authority, async confirm(op) {
      if (op.operationType === "intent" && existsSync(join(state, "arm"))) {
        writeFileSync(join(state, "after-commit"), "1", { mode: 0o600 });
        return new Promise(() => {});
      }
      return authority.confirm(op);
    } };
  },
}, prior);
try {
  if (prior) await reconcilePrivateOrderedSpoolCommit(f.spoolOptions, f.withGlobalLock);
  else writeFileSync(metadata, JSON.stringify({ dir: dirname(f.spoolPath), genesis: f.genesis }), { mode: 0o600 });
  // Fixture-only pause after peer authentication and before serving the
  // channel, to prove systemd does not report receiver readiness prematurely.
  while (existsSync(join(state, "hold-ready"))) await new Promise(resolve => setTimeout(resolve, 50));
  const peer = serveIntakePeer(Number(process.env.POSTA_INTAKE_CHANNEL_FD), f.coordinator, 10000);
  const gate = bindPrivateIntakeSendFence(f.spool, f.scope, f.withGlobalLock, peer);
  if (prior) {
    let sends = 0;
    try { await gate.withSendFence(() => { sends++; }, "t"); } catch {}
    if (sends) throw Error("pending unsubscribe admitted a send");
    writeFileSync(join(state, "recovered"), "1", { mode: 0o600 });
  }
  await peer.drained;
  let closed = false;
  try { gate.assertReady(); } catch { closed = true; }
  if (!closed) throw Error("disconnected receiver remained eligible");
  writeFileSync(join(state, "peer-lost"), "1", { mode: 0o600 });
} finally { await f.close(); }
