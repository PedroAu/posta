// Closed AWS Lambda bootstrap for the authority mediator deployment boundary.
// It deliberately imports no SDK, reads no request field or configuration and
// performs no I/O. A future operational mediator must replace this artifact
// only after the independent administrative root and IAM gates in ADR-018 are
// implemented and reviewed.
const headers = Object.freeze({
  "cache-control": "no-store",
  "content-type": "application/json",
});

export async function handler() {
  return Object.freeze({
    statusCode: 503,
    headers,
    body: '{"error":"unavailable"}',
  });
}
