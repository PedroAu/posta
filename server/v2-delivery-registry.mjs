// Internal composition bookkeeping only. Arbitrary code running in this
// process can import the registrar; this is not an authorization boundary,
// sandbox, attestation of SES credentials, or proof of host fencing.
const adapters = new WeakSet();

export function registerV2DeliveryAdapter(send) {
  if (typeof send !== "function") throw new Error("V2 delivery adapter unavailable");
  adapters.add(send);
}

export function assertV2DeliveryAdapter(send) {
  if (typeof send !== "function" || !adapters.has(send)) throw new Error("V2 delivery adapter unavailable");
}
