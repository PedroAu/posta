// Internal object-identity binding. This is not a security boundary against
// arbitrary code in this process, or proof of SES acceptance or host fencing.
const bindings = new WeakMap();
const attemptPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function captureAttemptDelivery(job, attemptId) {
  if (!job || typeof job !== 'object' || typeof attemptId !== 'string' || !attemptPattern.test(attemptId)) throw new Error('SES attempt identity unavailable');
  const delivery = Object.freeze({ ...job });
  bindings.set(delivery, attemptId);
  return delivery;
}

export function capturedAttemptId(delivery) {
  return delivery && typeof delivery === 'object' ? bindings.get(delivery) : undefined;
}
