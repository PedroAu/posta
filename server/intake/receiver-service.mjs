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
const notifyFd = Number(process.env.POSTA_NOTIFY_FD);
const watchdogUsec = process.env.WATCHDOG_USEC;
let watchdogTimer, heartbeatPending = false, notifyOpen = true, stopping = false;
if (watchdogUsec !== undefined && (!/^[1-9][0-9]{6,7}$/.test(watchdogUsec) || Number(watchdogUsec) < 1000000 || Number(watchdogUsec) > 60000000 ||
    process.env.WATCHDOG_PID !== String(process.pid))) throw new Error("intake service watchdog unavailable");
function closeNotify() {
  if (!notifyOpen) return;
  notifyOpen = false;
  try { closeSync(notifyFd); } catch { /* Failure is already terminal during stop. */ }
}
function stop(failed = false) {
  if (failed) process.exitCode = 1;
  if (stopping) return;
  stopping = true;
  clearInterval(watchdogTimer);
  closeNotify();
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
peer.ready().then(() => {
  if (stopping) return;
  server.listen({ fd: 3 }, () => {
    if (stopping) return;
    try {
      writeSync(notifyFd, "READY=1\nSTATUS=Intake channel connected; acknowledgements disabled");
      if (watchdogUsec === undefined) closeNotify();
      else {
        const intervalMs = Math.max(100, Math.floor(Number(watchdogUsec) / 3000));
        watchdogTimer = setInterval(() => {
          if (stopping || heartbeatPending) return;
          heartbeatPending = true;
          void peer.ready().then(() => {
            if (!stopping) writeSync(notifyFd, "WATCHDOG=1");
          }).catch(() => { /* The peer close path or systemd watchdog fails closed. */ })
            .finally(() => { heartbeatPending = false; });
        }, intervalMs);
      }
    }
    catch { stop(true); }
  });
}).catch(() => stop(true));
process.once("SIGTERM", () => stop());
process.once("SIGINT", () => stop());
