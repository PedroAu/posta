// Parse a bounded JSON document while rejecting duplicate object names. SNS
// signatures cover parsed string values, so silently accepting a later duplicate
// would make the verified and consumed evidence ambiguous.
export function parseStrictJson(body, { maxBytes = 262144, maxDepth = 64 } = {}) {
  if (!Buffer.isBuffer(body) || body.length > maxBytes || !Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > 128) throw new Error("invalid JSON");
  let source;
  try { source = new TextDecoder("utf-8", { fatal: true }).decode(body); } catch { throw new Error("invalid JSON"); }
  let i = 0;
  const literal = /(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/y;
  const error = () => { throw new Error("invalid JSON"); };
  const ws = () => { while (i < source.length && [32, 9, 10, 13].includes(source.charCodeAt(i))) i++; };
  function string() {
    if (source[i] !== '"') error();
    const start = i++;
    while (i < source.length) {
      const ch = source[i++];
      if (ch === '"') {
        try {
          const result = JSON.parse(source.slice(start, i));
          if (!result.isWellFormed()) error();
          return result;
        } catch { return error(); }
      }
      if (ch === "\\") {
        if (i >= source.length) error();
        i++;
      } else if (ch.charCodeAt(0) < 32) error();
    }
    return error();
  }
  function value(depth) {
    if (depth > maxDepth) error();
    ws();
    if (source[i] === '"') { string(); return; }
    if (source[i] === "{") {
      i++; ws();
      const names = new Set();
      if (source[i] === "}") { i++; return; }
      while (true) {
        ws(); const name = string();
        if (names.has(name)) error();
        names.add(name); ws();
        if (source[i++] !== ":") error();
        value(depth + 1); ws();
        const separator = source[i++];
        if (separator === "}") return;
        if (separator !== ",") error();
      }
    }
    if (source[i] === "[") {
      i++; ws();
      if (source[i] === "]") { i++; return; }
      while (true) {
        value(depth + 1); ws();
        const separator = source[i++];
        if (separator === "]") return;
        if (separator !== ",") error();
      }
    }
    literal.lastIndex = i;
    const match = literal.exec(source);
    if (!match) error();
    i = literal.lastIndex;
  }
  value(0); ws();
  if (i !== source.length) error();
  try { return JSON.parse(source); } catch { return error(); }
}
