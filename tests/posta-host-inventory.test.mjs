import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("inventário Linux não altera o host e reporta cobertura parcial", () => {
  const path = fileURLToPath(new URL("./posta_host_inventory_test.py", import.meta.url));
  const result = spawnSync("python3", ["-B", path], { encoding: "utf8", timeout: 15000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
});
