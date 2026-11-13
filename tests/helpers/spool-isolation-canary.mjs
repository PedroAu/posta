// Synthetic isolation canary; this cannot certify an untrusted host or daemon.
import assert from "node:assert/strict";
import { writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import net from "node:net";
import { networkInterfaces } from "node:os";
import { spawnSync } from "node:child_process";

assert.throws(() => writeFileSync("/opt/spool-test/forbidden", "x"), (error) => ["EROFS", "EACCES"].includes(error.code));
assert.equal(existsSync("/workspace"), false);
assert.equal(existsSync("/run/secrets"), false);
assert.equal(existsSync("/var/run/docker.sock"), false);
assert.equal(existsSync("/Users"), false);
const interfaces = Object.values(networkInterfaces()).flat().filter(Boolean);
assert.ok(interfaces.every((item) => item.internal), "external interface present");
assert.equal(readFileSync("/proc/net/route", "utf8").trim().split("\n").length, 1, "unexpected route");
assert.deepEqual(readdirSync("/proc").filter((name) => /^\d+$/.test(name)).sort(), ["1"], "unexpected process in namespace");
await new Promise((resolve, reject) => {
  const socket = net.connect({ host: "192.0.2.1", port: 443 });
  socket.setTimeout(1500, () => { socket.destroy(); reject(new Error("network probe timed out")); });
  socket.once("connect", () => { socket.destroy(); reject(new Error("network unexpectedly reachable")); });
  socket.once("error", (error) => {
    if (["ENETUNREACH", "EHOSTUNREACH"].includes(error.code)) resolve();
    else reject(error);
  });
});
console.log("canaries: readonly-root, no-workspace, no-secrets, no-network, process-namespace PASS");
const token = process.env.SPOOL_CANARY_TOKEN;
const peer = process.env.SPOOL_CANARY_PEER;
const pattern = process.env.SPOOL_CASE_PATTERN;
if (token || peer || pattern) {
  assert.match(token ?? "", /^[a-f0-9]{32}$/);
  assert.match(peer ?? "", /^[a-f0-9]{32}$/);
  assert.ok(pattern);
  const marker = join("/tmp", `fixture-owner-${token}`);
  const peerMarker = join("/tmp", `fixture-owner-${peer}`);
  writeFileSync(marker, "owned", { flag: "wx", mode: 0o600 });
  console.log(`PAIR_READY ${token}`);
  const deadline = Date.now() + 120000;
  while (!existsSync("/tmp/pair-release")) {
    if (Date.now() > deadline) throw new Error("pair release timed out");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  assert.equal(existsSync(peerMarker), false, "peer fixture namespace is shared");
  assert.throws(() => writeFileSync(peerMarker, "tamper", { flag: "r+" }), (error) => error.code === "ENOENT");
  assert.equal(readFileSync(marker, "utf8"), "owned");
  assert.throws(() => writeFileSync(`/opt/other-fixture/${peer}`, "x"));
  console.log(`PAIR_ISOLATION_PASS ${token}`);
}
const args = ["--test", "--test-reporter=spec"];
if (pattern) args.push(`--test-name-pattern=${pattern}`);
args.push("tests/synthetic-intake-spool.test.mjs");
const result = spawnSync(process.execPath, args, { stdio: "inherit", timeout: 30000 });
assert.equal(result.status, 0, "synthetic tests failed");
