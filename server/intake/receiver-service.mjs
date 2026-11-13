// Exec'd by the authenticated Linux service launcher. systemd owns the public
// listener. Neither a network address nor a coordinator is read from HTTP.
import { createIntakePeerClient } from "./peer-channel.mjs";
import { createExperimentalIntakeServer } from "./receiver.mjs";
import { closeSync, writeSync } from "node:fs";

if (process.platform !== "linux" || process.env.LISTEN_PID !== String(process.pid) ||
    process.env.LISTEN_FDS !== "1" || process.env.LISTEN_FDNAMES !== "public-intake" ||
    !/^[1-9][0-9]*$/.test(process.env.POSTA_INTAKE_CHANNEL_FD ?? "") || Number(process.env.POSTA_INTAKE_CHANNEL_FD) <= 3 ||
    !/^[1-9][0-9]*$/.test(process.env.POSTA_NOTIFY_FD ?? "") || Number(process.env.POSTA_NOTIFY_FD) <= 3 ||
    process.env.POSTA_NOTIFY_FD === process.env.POSTA_INTAKE_CHANNEL_FD) {
  throw new Error("intake service descriptors unavailable");
}
const peer = createIntakePeerClient(Number(process.env.POSTA_INTAKE_CHANNEL_FD), 10000);
const server = createExperimentalIntakeServer({ coordinator: peer, headersTimeoutMs: 5000, bodyTimeoutMs: 5000 });
let stopping = false;
function stop(failed = false) {
  if (failed) process.exitCode = 1;
  if (stopping) return;
  stopping = true;
  peer.close();
  server.close();
  server.closeAllConnections();
}
server.on("error", () => stop(true));
// A dead or unavailable coordinator cannot support intake. Terminate the
// socket-activated worker so systemd observes failure instead of reporting a
// seemingly healthy HTTP service indefinitely. The coordinator's own guard
// remains responsible for failing closed; this is not host fencing.
peer.closed.then(() => { if (!stopping) stop(true); });
const notifyFd = Number(process.env.POSTA_NOTIFY_FD);
peer.ready().then(() => {
  if (stopping) return;
  server.listen({ fd: 3 }, () => {
    if (stopping) return;
    try { writeSync(notifyFd, "READY=1\nSTATUS=Intake channel connected; acknowledgements disabled"); closeSync(notifyFd); }
    catch { stop(true); }
  });
}).catch(() => stop(true));
process.once("SIGTERM", () => stop());
process.once("SIGINT", () => stop());
