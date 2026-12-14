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
export function createRowMultisetV2(options) { return build(options, true); }
// Full audits need every primary row but never ask for sibling proofs. Do not
// retain a proof capability or a Map of all 256 prefixes per distinct row.
export function summarizeRowMultisetV2(options) { return build(options, false); }

function summaryRoot(state, emptyAt, fence, maxNodes) {
  const paths = Array.from(state.leaves.keys(), key => ({key, path: bits(key)}));
  if (!paths.length) return emptyAt(0);
  paths.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

  // Same length-prefixed bytes as branch(). Only the domain and namespace
  // can be non-ASCII. Prefix, lowercase hex hashes and counts are ASCII.
  const header = frameV2(["posta/main-v2/branch", state.namespace]);
  const scratch = Buffer.alloc(header.length + 5 * 4 + 256 + 2 * (64 + 16));
  header.copy(scratch);
  function combine(prefix, left, right) {
    const count = left.count + right.count;
    if (!Number.isSafeInteger(count)) fail();
    let offset = header.length;
    for (const field of [prefix, left.hash, String(left.count), right.hash, String(right.count)]) {
      offset = scratch.writeUInt32BE(field.length, offset);
      if (scratch.write(field, offset, "ascii") !== field.length) fail();
      offset += field.length;
    }
    return {count, hash: createHmac("sha256", state.key).update(scratch.subarray(0, offset)).digest("hex")};
  }

  // Sorted keys sharing a prefix form one contiguous range. Split at its
  // first differing bit, then fold the unary path back to the parent.
  let nodes = 0;
  function fold(start, end, depth) {
    const {key, path} = paths[start];
    const last = paths[end - 1].path;
    let split = depth;
    while (split < 256 && path[split] === last[split]) split++;
    nodes += split - depth + 1;
    if (nodes > maxNodes) fail();
    let node;
    if (split === 256) {
      fence();
      const value = state.leaves.get(key);
      node = leaf(state, key, value.row, value.count);
    } else {
      let mid = start + 1;
      while (paths[mid].path[split] === "0") mid++;
      node = combine(path.slice(0, split), fold(start, mid, split + 1), fold(mid, end, split + 1));
    }
    for (let i = split - 1; i >= depth; i--) {
      const sibling = emptyAt(i + 1), prefix = path.slice(0, i);
      node = path[i] === "0" ? combine(prefix, node, sibling) : combine(prefix, sibling, node);
    }
    return node;
  }
  try { return fold(0, paths.length, 0); }
  finally { scratch.fill(0); }
}

function build({ integrityKey, namespace, rows, assertFence, maxRows = 100000, maxBytes = 16777216, maxNodes = 1000000 }, proofs) {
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
      if (prior) {
        const same = prior.row.equals(row);
        row.fill(0);
        if (!same || !Number.isSafeInteger(prior.count + 1)) fail();
        prior.count++;
      } else {
        state.leaves.set(key, {row, count: 1});
      }
    }
    if (!proofs) {
      const root = summaryRoot(state, emptyAt, fence, maxNodes);
      fence();
      return Object.freeze({version: 2, root: root.hash, count: root.count, distinct: state.leaves.size});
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
  finally {
    if (!proofs) {
      state.key.fill(0);
      for (const value of state.leaves.values()) value.row.fill(0);
    }
  }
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
