// Internal composition bookkeeping only. Arbitrary code running in this
// process can import the registrar; this is not an authorization boundary,
// sandbox, attestation of SES credentials, or proof of host fencing.
const adapters = new WeakMap();

export function registerV2DeliveryAdapter(send, registration) {
  if (typeof send !== "function") throw new Error("V2 delivery adapter unavailable");
  adapters.set(send, registration);
}

export function assertV2DeliveryAdapter(send) {
  if (typeof send !== "function" || !adapters.has(send)) throw new Error("V2 delivery adapter unavailable");
}

// A registered function by itself does not bind an owner test to the same
// delivery object, sender, event destination configuration or unsubscribe URL.
export function assertOwnerTestDelivery(delivery, config) {
  const registration = adapters.get(delivery?.sendV2);
  if (!registration || registration.delivery !== delivery || registration.sender !== config.sender ||
      registration.appUrl !== config.appUrl || registration.configurationSet !== config.configurationSet ||
      registration.mode !== 'ses' || registration.owner !== config.ownerEmail || !registration.hasClient) {
    throw new Error('Owner test adapter unavailable');
  }
}
