import { constants, closeSync, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const helper = resolve(dirname(fileURLToPath(import.meta.url)), "../scripts/maintenance-fence-lock.py");

// Advisory, single-host fencing for cooperating processes only. Directory
// replacement, network filesystems and non-cooperating writers remain outside
// this contract. Never treat this as evidence to clear leases or resume sends.
export function acquireMaintenanceFence(directory, mode = "shared") {
  if (!isAbsolute(directory || "") || !["shared", "exclusive"].includes(mode)) {
    throw new Error("Diretório absoluto de fencing e modo válidos são obrigatórios.");
  }
  if (typeof process.getuid !== "function" || !Number.isInteger(constants.O_NOFOLLOW)) {
    throw new Error("Fencing indisponível nesta plataforma.");
  }
  const canonical = realpathSync(directory);
  if (canonical !== resolve(directory)) throw new Error("Diretório de fencing não pode usar alias.");
  const dir = lstatSync(canonical);
  if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || dir.uid !== process.getuid()) {
    throw new Error("Diretório de fencing deve ser privado e pertencer ao processo.");
  }
  const path = join(canonical, "posta-maintenance.lock");
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const file = fstatSync(fd);
    const entry = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1 || (file.mode & 0o077) !== 0 ||
        file.uid !== process.getuid() || entry.dev !== file.dev || entry.ino !== file.ino) {
      throw new Error("Arquivo de fencing inválido.");
    }
    // Do not resolve an executable through an untrusted PATH: a substituted
    // helper that exits zero without acquiring a lock would falsely fence.
    const child = spawnSync("/usr/bin/python3", [helper, mode], { stdio: ["ignore", "ignore", "ignore", fd], timeout: 5000 });
    if (child.error || child.status !== 0) throw new Error("Fencing indisponível ou em uso.");
    const after = lstatSync(path);
    const dirAfter = lstatSync(canonical);
    if (after.dev !== file.dev || after.ino !== file.ino ||
        dirAfter.dev !== dir.dev || dirAfter.ino !== dir.ino) {
      throw new Error("Arquivo ou diretório de fencing foi substituído.");
    }
    let closed = false, invalid = false;
    const release = () => { if (!closed) { closeSync(fd); closed = true; } };
    Object.defineProperty(release, 'assertHeld', { value() {
      if (closed || invalid) throw new Error("Fencing indisponível.");
      try {
        const currentFile = fstatSync(fd), currentEntry = lstatSync(path), currentDir = lstatSync(canonical);
        if (!currentFile.isFile() || currentFile.nlink !== 1 || (currentFile.mode & 0o077) !== 0 || currentFile.uid !== process.getuid() ||
            currentFile.dev !== file.dev || currentFile.ino !== file.ino || currentEntry.dev !== file.dev || currentEntry.ino !== file.ino ||
            !currentDir.isDirectory() || (currentDir.mode & 0o077) !== 0 || currentDir.uid !== process.getuid() || currentDir.dev !== dir.dev || currentDir.ino !== dir.ino) throw new Error("Fencing indisponível.");
        return true;
      } catch { invalid = true; throw new Error("Fencing indisponível."); }
    } });
    return Object.freeze(release);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
