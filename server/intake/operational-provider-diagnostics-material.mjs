import { createHash } from "node:crypto";
import { constants, openSync, closeSync, lstatSync, fstatSync, readSync } from "node:fs";
import { parseStrictJson } from "./strict-json.mjs";
import { captureProviderDiagnosticsConfig } from "./provider-diagnostics-contract.mjs";

const unavailable = () => new Error("provider diagnostics material unavailable");
const loaded = new Set();
const names = { config: "posta-provider-diagnostics-config", pin: "posta-provider-diagnostics-config-sha256", credentials: "posta-provider-diagnostics-credentials" };
function readCredential(directory, name, maximum) {
  const path = `${directory}/${name}`;
  let fd;
  try {
    const edge = lstatSync(path);
    if (!edge.isFile() || edge.nlink !== 1 || edge.uid !== process.geteuid() ||
        ![0, process.getegid()].includes(edge.gid) || (edge.mode & 0o777) !== 0o400 ||
        edge.size < 1 || edge.size > maximum) throw unavailable();
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_CLOEXEC);
    const opened = fstatSync(fd), bytes = Buffer.alloc(edge.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count <= 0) throw unavailable();
      offset += count;
    }
    const after = lstatSync(path), afterFd = fstatSync(fd);
    for (const info of [opened, after, afterFd]) {
      if (["dev", "ino", "size", "mode", "uid", "gid", "nlink", "mtimeMs", "ctimeMs"].some((key) => info[key] !== edge[key])) throw unavailable();
    }
    return bytes;
  } catch { throw unavailable(); } finally { if (fd !== undefined) closeSync(fd); }
}
function directory(role) {
  const expected = role === "coordinator" ? "/run/credentials/posta-intake-coordinator.service" :
    role === "provider-diagnostics" ? "/run/credentials/posta-provider-diagnostics.service" : null;
  if (!expected || loaded.has(role) || process.platform !== "linux" || process.env.NODE_ENV !== "production" ||
      process.env.POSTA_INTAKE_ROLE !== role || process.env.CREDENTIALS_DIRECTORY !== expected ||
      process.env.SYSTEMD_EXEC_PID !== String(process.pid) || !/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
      process.env.AWS_LAMBDA_FUNCTION_NAME || process.argv.length !== 1 || process.getuid() <= 0 ||
      process.getuid() !== process.geteuid() || process.getgid() !== process.getegid()) throw unavailable();
  const info = lstatSync(expected);
  if (!info.isDirectory() || info.uid !== process.geteuid() || ![0, process.getegid()].includes(info.gid) ||
      ![0o500, 0o700].includes(info.mode & 0o777)) throw unavailable();
  loaded.add(role);
  return expected;
}
export function loadProviderDiagnosticsMaterial() {
  const role = process.env.POSTA_INTAKE_ROLE, path = directory(role);
  const bytes = readCredential(path, names.config, 8192), pin = readCredential(path, names.pin, 65);
  if (pin.toString("ascii") !== `${createHash("sha256").update(bytes).digest("hex")}\n`) throw unavailable();
  const config = captureProviderDiagnosticsConfig(parseStrictJson(bytes, { maxBytes: 8192, maxDepth: 2 }));
  if (role === "coordinator") return Object.freeze({ config });
  const secret = readCredential(path, names.credentials, 16384);
  try {
    const credentials = parseStrictJson(secret, { maxBytes: 16384, maxDepth: 2 });
    return Object.freeze({ config, credentials });
  } finally { secret.fill(0); }
}
