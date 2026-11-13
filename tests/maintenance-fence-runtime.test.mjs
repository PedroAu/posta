import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { acquireMaintenanceFence } from "../server/maintenance-fence.mjs";

const moduleUrl = pathToFileURL(resolve("server/maintenance-fence.mjs")).href;
const startupTimeoutMs = 30000;

function waitForStartup(child, expected, label) {
  return new Promise((resolveStartup, rejectStartup) => {
    let stdout = "";
    let stderr = "";
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.stderr.off("data", onErrorData);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    const onData = (data) => {
      stdout += data.toString();
      if (expected.test(stdout)) {
        cleanup();
        resolveStartup();
      }
    };
    const onErrorData = (data) => { stderr = (stderr + data.toString()).slice(-4096); };
    const onExit = (code, signal) => {
      cleanup();
      rejectStartup(new Error(`${label} encerrou antes de iniciar (code=${code}, signal=${signal}): ${stderr}`));
    };
    const onError = (error) => { cleanup(); rejectStartup(error); };
    const timer = setTimeout(() => {
      cleanup();
      rejectStartup(new Error(`${label} não iniciou em ${startupTimeoutMs} ms: ${stderr}`));
    }, startupTimeoutMs);
    child.stdout.on("data", onData);
    child.stderr.on("data", onErrorData);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

async function startWorker(dir) {
  const script = "import(process.argv[1]).then(({acquireMaintenanceFence}) => { acquireMaintenanceFence(process.argv[2]); console.log('ready'); setInterval(() => {}, 1000); });";
  const child = spawn(process.execPath, ["-e", script, moduleUrl, dir], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    await waitForStartup(child, /^ready\r?\n/, "Worker");
    return child;
  } catch (error) {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    throw error;
  }
}

test("fencing cooperante mantém lock entre processos e falha fechado em colisão", { timeout: 45000 }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "posta-fence-runtime-")));
  let child;
  let release;
  try {
    child = await startWorker(dir);
    assert.throws(() => acquireMaintenanceFence(dir, "exclusive"), /em uso/);
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
    child = undefined;
    release = acquireMaintenanceFence(dir, "exclusive");
    assert.throws(() => acquireMaintenanceFence(dir, "shared"), /em uso/);
    release(); release = undefined;
    const shared = acquireMaintenanceFence(dir, "shared");
    shared(); shared();
  } finally {
    release?.();
    if (child?.pid && child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; }
    rmSync(dir, { recursive: true });
  }
});

test("entry point obrigatório recusa inicialização sem diretório de fencing", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "posta-fence-index-")));
  const db = join(dir, "fixture.sqlite");
  try {
    const result = spawnSync(process.execPath, ["server/index.mjs"], {
      env: { PATH: process.env.PATH, DOTENV_CONFIG_PATH: "/dev/null", POSTA_FENCE_REQUIRED: "true", DATABASE_PATH: db },
      encoding: "utf8",
      timeout: startupTimeoutMs,
    });
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Fencing obrigatório/);
    assert.equal(existsSync(db), false);
  } finally { rmSync(dir, { recursive: true }); }
});

test("entry point produção recusa antes de criar ou tocar fence e banco", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "posta-fence-prod-order-")));
  const lock = join(dir, "posta-maintenance.lock");
  const db = join(dir, "fixture.sqlite");
  const run = (fenceDir, dbPath) => spawnSync(process.execPath, ["server/index.mjs"], {
    env: { PATH: process.env.PATH, DOTENV_CONFIG_PATH: "/dev/null", NODE_ENV: "production", POSTA_FENCE_REQUIRED: "true", POSTA_FENCE_DIR: fenceDir, DATABASE_PATH: dbPath, SEND_ENABLED: "true", TEST_SEND_ENABLED: "true" },
    encoding: "utf8", timeout: startupTimeoutMs,
  });
  try {
    const first = run(dir, db);
    assert.ifError(first.error);
    assert.notEqual(first.status, 0);
    assert.match(first.stderr, /Bootstrap de produção indisponível/);
    assert.equal(existsSync(lock), false);
    assert.equal(existsSync(db), false);

    const missingDir = join(dir, "not-created");
    const second = run(missingDir, join(missingDir, "fixture.sqlite"));
    assert.ifError(second.error);
    assert.notEqual(second.status, 0);
    assert.match(second.stderr, /Bootstrap de produção indisponível/);
    assert.equal(existsSync(missingDir), false);

    writeFileSync(lock, "fixture-lock", { mode: 0o600 });
    writeFileSync(db, "fixture-db", { mode: 0o600 });
    writeFileSync(`${db}-wal`, "fixture-wal", { mode: 0o600 });
    writeFileSync(`${db}-shm`, "fixture-shm", { mode: 0o600 });
    const paths = [lock, db, `${db}-wal`, `${db}-shm`];
    const files = paths.map((path) => ({ bytes: readFileSync(path), stat: lstatSync(path) }));
    const third = run(dir, db);
    assert.ifError(third.error);
    assert.notEqual(third.status, 0);
    assert.match(third.stderr, /Bootstrap de produção indisponível/);
    for (const [index, path] of paths.entries()) {
      const after = lstatSync(path);
      assert.deepEqual(readFileSync(path), files[index].bytes);
      for (const key of ["dev", "ino", "mode", "size", "mtimeMs"]) assert.equal(after[key], files[index].stat[key]);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("entry point real conserva lock compartilhado até processo terminar", { timeout: 45000 }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "posta-fence-process-")));
  const db = join(dir, "fixture.sqlite");
  let child;
  try {
    child = spawn(process.execPath, ["server/index.mjs"], {
      env: { PATH: process.env.PATH, DOTENV_CONFIG_PATH: "/dev/null", POSTA_FENCE_REQUIRED: "true",
        POSTA_FENCE_DIR: dir, DATABASE_PATH: db, PORT: "0", BIND_HOST: "127.0.0.1",
        NODE_ENV: "test", EMAIL_PROVIDER: "smtp", SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForStartup(child, /Posta API/, "Servidor");
    assert.throws(() => acquireMaintenanceFence(dir, "exclusive"), /em uso/);
    const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; child = undefined;
    const release = acquireMaintenanceFence(dir, "exclusive"); release();
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; }
    rmSync(dir, { recursive: true });
  }
});

test("fencing recusa diretório não privado e aliases de arquivo", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "posta-fence-path-")));
  try {
    chmodSync(dir, 0o755);
    assert.throws(() => acquireMaintenanceFence(dir), /privado/);
    chmodSync(dir, 0o700);
    const path = join(dir, "posta-maintenance.lock");
    symlinkSync(join(dir, "target"), path);
    assert.throws(() => acquireMaintenanceFence(dir));
    renameSync(path, join(dir, "link"));
    const release = acquireMaintenanceFence(dir);
    release();
    linkSync(path, join(dir, "hardlink"));
    assert.throws(() => acquireMaintenanceFence(dir), /inválido/);
  } finally { rmSync(dir, { recursive: true }); }
});
