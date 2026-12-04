// Internal deterministic multiset primitive. It proves an exact canonical row
// (or its absence), not completeness of an arbitrary SQL/business predicate.
import { createHmac } from "node:crypto";
import { requireSynchronousGuard } from "./guard-result.mjs";

const states = new WeakMap();
const hashPattern = /^[0-9a-f]{64}$/;
const fail = () => { throw new Error("Checkpoint V2 indisponível."); };
export function frameV2(parts) {
  return Buffer.concat(parts.flatMap(part => {
    const value = Buffer.from(part);
    if (value.length > 0xffffffff) fail();
    const length = Buffer.alloc(4); length.writeUInt32BE(value.length);
    return [length, value];
  }));
}
export function macV2(key, domain, ...parts) {
  return createHmac("sha256", key).update(frameV2([domain, ...parts])).digest("hex");
}
export function canonicalRowV2(cells) {
  if (!Array.isArray(cells) || !cells.length) fail();
  return frameV2(cells.map(cell => {
    if (!cell || !["null", "text", "blob", "integer"].includes(cell.type)) fail();
    if (cell.type === "null") {
      if (cell.value !== null) fail();
      return frameV2(["null", Buffer.alloc(0)]);
    }
    if (!(cell.value instanceof Uint8Array)) fail();
    return frameV2([cell.type, cell.value]);
  }));
}
const bits = key => [...key].map(n => Number.parseInt(n, 16).toString(2).padStart(4, "0")).join("");
const validNode = node => node && hashPattern.test(node.hash) && Number.isSafeInteger(node.count) && node.count >= 0;
function empty(state, depth) {
  return { hash: macV2(state.key, "posta/main-v2/empty", state.namespace, String(depth)), count: 0 };
}
function branch(state, prefix, left, right) {
  const count = left.count + right.count;
  if (!Number.isSafeInteger(count)) fail();
  if (!count) return empty(state, prefix.length);
  return { count, hash: macV2(state.key, "posta/main-v2/branch", state.namespace, prefix,
    left.hash, String(left.count), right.hash, String(right.count)) };
}
function leaf(state, key, value, count) {
  return { count, hash: macV2(state.key, "posta/main-v2/leaf", state.namespace, key, value, String(count)) };
}
function checked(key, namespace) {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32 || typeof namespace !== "string" || !namespace || Buffer.byteLength(namespace) > 1024) fail();
  return { key: Buffer.from(key), namespace };
}
export function createRowMultisetV2({ integrityKey, namespace, rows, assertFence, maxRows = 100000, maxBytes = 16777216, maxNodes = 1000000 }) {
  const state = { ...checked(integrityKey, namespace), leaves: new Map(), nodes: new Map(), closed: false };
  if (!rows || typeof rows[Symbol.iterator] !== "function" || typeof assertFence !== "function" ||
    ![maxRows, maxBytes, maxNodes].every(value => Number.isSafeInteger(value) && value >= 0)) { state.key.fill(0); fail(); }
  const fence = () => requireSynchronousGuard(assertFence(), "Checkpoint V2 indisponível.");
  // Empty hashes depend only on this reconstruction's private key, namespace
  // and depth. Keep them local to the synchronous rebuild, never as a proof
  // or a cache shared across transactions or observations.
  const emptyNodes = new Map();
  const emptyAt = depth => {
    let node = emptyNodes.get(depth);
    if (!node) { node = empty(state, depth); emptyNodes.set(depth, node); }
    return node;
  };
  let usedRows = 0, usedBytes = 0;
  try {
    fence();
    for (const input of rows) {
      fence();
      if (!(input instanceof Uint8Array)) fail();
      if (++usedRows > maxRows || (usedBytes += input.byteLength) > maxBytes) fail();
      const row = Buffer.from(input), key = macV2(state.key, "posta/main-v2/row-key", namespace, row);
      const prior = state.leaves.get(key);
      if (prior && !prior.row.equals(row)) fail();
      const count = (prior?.count ?? 0) + 1;
      if (!Number.isSafeInteger(count)) fail();
      state.leaves.set(key, { row, count });
    }
    for (const [key, value] of state.leaves) {
      fence();
      let path = bits(key), node = leaf(state, key, value.row, value.count);
      state.nodes.set(path, node);
      while (path.length) {
        const prefix = path.slice(0, -1), left = state.nodes.get(`${prefix}0`) ?? emptyAt(path.length);
        const right = state.nodes.get(`${prefix}1`) ?? emptyAt(path.length);
        node = branch(state, prefix, left, right); state.nodes.set(prefix, node); path = prefix;
        if (state.nodes.size > maxNodes) fail();
      }
    }
    fence();
    const root = state.nodes.get("") ?? emptyAt(0);
    const capability = Object.freeze({ version: 2, root: root.hash, count: root.count, distinct: state.leaves.size });
    states.set(capability, state); return capability;
  } catch { state.key.fill(0); fail(); }
}
export function proveRowMultisetV2(capability, canonicalRow) {
  const state = states.get(capability);
  if (!state || state.closed || !(canonicalRow instanceof Uint8Array)) fail();
  const key = macV2(state.key, "posta/main-v2/row-key", state.namespace, canonicalRow), path = bits(key);
  const value = state.leaves.get(key);
  if (value && !value.row.equals(canonicalRow)) fail();
  const siblings = [];
  for (let depth = 1; depth <= 256; depth++) {
    const sibling = path.slice(0, depth - 1) + (path[depth - 1] === "0" ? "1" : "0");
    siblings.push(Object.freeze({ ...(state.nodes.get(sibling) ?? empty(state, depth)) }));
  }
  return Object.freeze({ version: 2, key, count: value?.count ?? 0, siblings: Object.freeze(siblings) });
}
export function verifyRowMultisetV2({ integrityKey, namespace, root, count, canonicalRow, proof }) {
  let state;
  try {
    state = checked(integrityKey, namespace);
    if (!hashPattern.test(root) || !Number.isSafeInteger(count) || count < 0 || !(canonicalRow instanceof Uint8Array) ||
      proof?.version !== 2 || !Number.isSafeInteger(proof.count) || proof.count < 0 || !Array.isArray(proof.siblings) || proof.siblings.length !== 256) return false;
    const key = macV2(state.key, "posta/main-v2/row-key", namespace, canonicalRow);
    if (proof.key !== key) return false;
    const path = bits(key);
    let node = proof.count ? leaf(state, key, canonicalRow, proof.count) : empty(state, 256);
    for (let depth = 256; depth > 0; depth--) {
      const sibling = proof.siblings[depth - 1];
      if (!validNode(sibling) || (!sibling.count && sibling.hash !== empty(state, depth).hash)) return false;
      node = path[depth - 1] === "0" ? branch(state, path.slice(0, depth - 1), node, sibling) : branch(state, path.slice(0, depth - 1), sibling, node);
    }
    return node.hash === root && node.count === count;
  } catch { return false; }
  finally { state?.key.fill(0); }
}
export function closeRowMultisetV2(capability) {
  const state = states.get(capability);
  if (!state || state.closed) return;
  state.closed = true; state.key.fill(0);
  for (const value of state.leaves.values()) value.row.fill(0);
  state.leaves.clear(); state.nodes.clear();
}
