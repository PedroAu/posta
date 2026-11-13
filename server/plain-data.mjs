import { types } from "node:util";

// Capture trusted composition inputs without invoking accessors. The check
// rejects ordinary JavaScript proxies where Node can identify them; it does
// not establish a security boundary against privileged code in the process.
export function capturePlainData(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) || types.isProxy(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error("Composição interna inválida.");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (keys.some((key) => typeof key !== "string" || !("value" in descriptors[key]) || (allowed && !allowed.includes(key)))) throw new Error("Composição interna inválida.");
  const result = Object.create(null);
  for (const key of keys) Object.defineProperty(result, key, { value: descriptors[key].value, enumerable: true });
  return Object.freeze(result);
}
