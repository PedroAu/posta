// Synthetic canary only. This intentionally changes Node's global timer API.
// It is not a containment layer for the old Posta release.
let blocked = 0;
const blockedInterval = Object.freeze({ unref() { return this; }, ref() { return this; } });
globalThis.setInterval = function canaryBlockInterval() {
  blocked += 1;
  return blockedInterval;
};
globalThis.__rollbackCanaryIntervalsBlocked = () => blocked;
