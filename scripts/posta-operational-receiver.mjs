// The socket is supplied by systemd and FD32 by the pinned supervisor.
// The receiver stages bounded input and continues to return HTTP 503 until the
// durable spool barrier and replay have been validated.
import { fstatSync } from "node:fs";
import { createOperationalClosedIntakeServer } from "../server/intake/receiver.mjs";
import {
  closeOperationalIngressChannel,
  loadOperationalClosedIngressReceiverChannel,
} from "../server/intake/operational-ingress-staging-channel.mjs";

if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== "1" ||
    process.env.LISTEN_FDNAMES !== "public-intake" || !fstatSync(3).isSocket()) {
  throw new Error("operational receiver unavailable");
}
const channel = loadOperationalClosedIngressReceiverChannel();
const server = createOperationalClosedIntakeServer({
  channel, headersTimeoutMs: 5000, bodyTimeoutMs: 5000,
});
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  closeOperationalIngressChannel(channel);
  server.close();
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
server.once("error", () => {
  process.exitCode = 1;
  stop();
});
server.listen({ fd: 3 });
