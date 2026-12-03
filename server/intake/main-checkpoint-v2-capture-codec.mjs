// SQL uses only innocuous SQLite builtins. Values enter JSON as hex strings,
// never as JSON numbers/text interpreted from application input.
import { canonicalRowV2 } from "./authenticated-row-multiset-v2.mjs";
const fail = () => { throw new Error("Imagem SQL do checkpoint V2 indisponível."); };
const quote = name => { if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) fail(); return `"${name}"`; };
function grouped(parts, combine) {
  while (parts.length > 1) {
    const next = [];
    for (let offset = 0; offset < parts.length; offset += 64) next.push(combine(parts.slice(offset, offset + 64)));
    parts = next;
  }
  return parts[0];
}
export function mainCaptureImageSqlV2(columns, alias) {
  if (!Array.isArray(columns) || !columns.length || !["OLD", "NEW"].includes(alias)) fail();
  const cells = columns.map(column => {
    const value = `${alias}.${quote(column.name)}`;
    return `CASE WHEN typeof(${value}) IN ('null','text','blob','integer') THEN json_array(typeof(${value}),hex(CAST(${value} AS BLOB))) ELSE RAISE(ABORT,'unsupported checkpoint storage class') END`;
  });
  return grouped(cells, parts => `json_array(${parts.join(",")})`);
}
export function mainCaptureSizeSqlV2(columns, alias) {
  if (!Array.isArray(columns) || !columns.length || !["OLD", "NEW"].includes(alias)) fail();
  return grouped(columns.map(column => {
    const value = `${alias}.${quote(column.name)}`;
    return `(12+length(typeof(${value}))+coalesce(length(CAST(${value} AS BLOB)),0))`;
  }), parts => `(${parts.join("+")})`);
}
export function decodeMainCaptureImageV2(image, columnCount, maxBytes) {
  if (typeof image !== "string" || !Number.isSafeInteger(columnCount) || columnCount < 1 ||
    !Number.isSafeInteger(maxBytes) || maxBytes < 1 || image.length > 2 * maxBytes + 4 * columnCount) fail();
  let parsed; try { parsed = JSON.parse(image); } catch { fail(); }
  if (JSON.stringify(parsed) !== image) fail();
  const cells = []; let bytes = 0;
  function visit(value, depth = 0) {
    if (!Array.isArray(value) || !value.length || depth > 16) fail();
    if (typeof value[0] === "string") {
      if (value.length !== 2 || !["null", "text", "blob", "integer"].includes(value[0]) || typeof value[1] !== "string" || !/^(?:[0-9A-F]{2})*$/.test(value[1])) fail();
      const [type, hex] = value;
      if (type === "null" && hex !== "") fail();
      const raw = Buffer.from(hex, "hex");
      if (type === "integer") {
        const integer = raw.toString("ascii");
        if (!/^(0|-?[1-9][0-9]*)$/.test(integer) || !Buffer.from(integer).equals(raw) || BigInt(integer) < -(1n << 63n) || BigInt(integer) >= (1n << 63n)) fail();
      }
      bytes += 12 + type.length + raw.length;
      if (bytes > maxBytes || cells.length >= columnCount) fail();
      cells.push({ type, value: type === "null" ? null : raw });
    } else {
      if (value.length > 64) fail();
      for (const child of value) visit(child, depth + 1);
    }
  }
  visit(parsed); if (cells.length !== columnCount) fail();
  return canonicalRowV2(cells);
}
