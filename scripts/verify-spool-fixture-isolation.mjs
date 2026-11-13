// Local synthetic gate only. Docker host, daemon, image and test code are trusted.
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

const cases = [
  "frame v1 usa comprimento",
  "spool SNS confirma",
  "token e chave efêmera",
  ...["before-main-commit", "after-main-commit", "before-spool-commit", "after-spool-commit"].map((p) => `replay recupera fronteira ${p}`),
  "digest divergente põe",
  "crash antes e após",
  "falha SQLite antes",
  "instalações com mesmo",
  "harness não abre",
  "rejeita caminhos fora",
  "recusa bancos preexistentes",
  "cleanup recusa",
  "detecta substituição",
];
const suffix = randomBytes(8).toString("hex");
const image = `posta-spool-fixture-gate:${suffix}`;
const files = [
  "tests/fixtures/spool-isolation.Dockerfile",
  "tests/helpers/synthetic-intake-spool.mjs",
  "tests/helpers/spool-isolation-canary.mjs",
  "tests/synthetic-intake-spool.test.mjs",
];
const tar = spawnSync("tar", ["-cf", "-", ...files], { maxBuffer: 4 * 1024 * 1024 });
if (tar.status !== 0) throw new Error("could not create minimal build context");
const build = spawnSync("docker", ["build", "--network=none", "-f", files[0], "-t", image, "-"], {
  input: tar.stdout, encoding: "utf8", timeout: 120000, maxBuffer: 4 * 1024 * 1024,
});
if (build.status !== 0) throw new Error(`offline image build failed: ${build.stderr}`);
const inspect = spawnSync("docker", ["image", "inspect", image, "--format", "{{.Id}}"], { encoding: "utf8" });
if (inspect.status !== 0) throw new Error("image inspect failed");
console.log(`image ${inspect.stdout.trim()}`);

function start(name, token, peer, pattern) {
  const args = ["run", "--rm", "--name", name, "--network", "none", "--read-only",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "32",
    "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=32m,mode=1777",
    "-e", `SPOOL_CANARY_TOKEN=${token}`, "-e", `SPOOL_CANARY_PEER=${peer}`,
    "-e", `SPOOL_CASE_PATTERN=^${pattern}`, image];
  const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let wake;
  const ready = new Promise((resolve) => { wake = resolve; });
  const onData = (data) => {
    output += data.toString();
    if (output.includes(`PAIR_READY ${token}`)) wake();
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output }));
  });
  return { ready, done, getOutput: () => output };
}

async function runPair(pattern, index) {
  const a = randomBytes(16).toString("hex");
  const b = randomBytes(16).toString("hex");
  const names = [`posta-spool-${suffix}-${index}-a`, `posta-spool-${suffix}-${index}-b`];
  const pair = [start(names[0], a, b, pattern), start(names[1], b, a, pattern)];
  let timer;
  try {
    await Promise.race([
      Promise.all(pair.map((item) => item.ready)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("container readiness timeout")), 120000); }),
      ...pair.map((item) => item.done.then((result) => { throw new Error(`container exited before ready: ${result.output}`); })),
    ]);
    clearTimeout(timer);
    for (const name of names) {
      const release = spawnSync("docker", ["exec", name, "node", "-e", "require('node:fs').writeFileSync('/tmp/pair-release','ok',{flag:'wx'})"], { encoding: "utf8", timeout: 10000 });
      if (release.status !== 0) throw new Error(`pair release failed: ${release.stderr}`);
    }
    const results = await Promise.all(pair.map((item) => item.done));
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result.code !== 0 || !result.output.includes(`PAIR_ISOLATION_PASS ${i ? b : a}`) ||
        !result.output.includes("ℹ pass 1") || !result.output.includes("ℹ fail 0")) {
        throw new Error(`fixture ${index}/${i} failed: ${result.output}`);
      }
    }
    console.log(`PASS ${index + 1}/${cases.length}: ${pattern} (2 namespaces, 1 selected test each)`);
  } catch (error) {
    clearTimeout(timer);
    for (const name of names) spawnSync("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 10000 });
    throw error;
  }
}

let next = 0;
const results = await Promise.allSettled(Array.from({ length: 2 }, async () => {
  while (next < cases.length) {
    const index = next++;
    await runPair(cases[index], index);
  }
}));
const failure = results.find((result) => result.status === "rejected");
if (failure) throw failure.reason;
console.log("PASS per-case namespaces; host/daemon/test code remain trusted; controlled multi-fixture alias cases intentionally share their test namespace");
