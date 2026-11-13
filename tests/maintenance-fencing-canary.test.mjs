import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const helper = resolve("tests/helpers/maintenance-fence-canary.py");

async function hold(command, path) {
  const child = spawn("python3", [helper, command, path], { stdio: ["ignore", "pipe", "pipe"] });
  const [chunk] = await once(child.stdout, "data");
  assert.equal(chunk.toString().trim(), "ready");
  return child;
}

function probe(path) {
  return spawnSync("python3", [helper, "probe-exclusive", path]).status;
}

async function terminate(child) {
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

test("flock canário bloqueia saída enquanto instâncias cooperantes existem e libera após crash", { timeout: 10000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-fence-canary-"));
  const path = join(dir, "fence.lock");
  let first;
  let second;
  try {
    first = await hold("hold-shared", path);
    second = await hold("exec-shared", path);
    assert.equal(probe(path), 2);
    await terminate(first);
    first = undefined;
    assert.equal(probe(path), 2, "um descritor herdado continua prendendo o lock");
    await terminate(second);
    second = undefined;
    assert.equal(probe(path), 0);
    first = await hold("hold-exclusive", path);
    assert.equal(probe(path), 2, "dois comandos exclusivos não podem prosseguir juntos");
    const symlink = join(dir, "link.lock");
    symlinkSync(path, symlink);
    assert.notEqual(probe(symlink), 0, "link simbólico não é aceito");
  } finally {
    if (first) await terminate(first);
    if (second) await terminate(second);
    rmSync(dir, { recursive: true });
  }
});

test("substituir arquivo de lock quebra exclusão e exige controle externo do diretório", { timeout: 10000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-fence-replace-"));
  const path = join(dir, "fence.lock");
  let child;
  try {
    child = await hold("hold-shared", path);
    assert.equal(probe(path), 2);
    renameSync(path, join(dir, "previous.lock"));
    // A newly created inode gets a different lock. This is a demonstrated
    // limitation, not a fencing strategy for the operational database.
    assert.equal(probe(path), 0);
  } finally {
    if (child) await terminate(child);
    rmSync(dir, { recursive: true });
  }
});
