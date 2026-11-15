// Laboratory-only outbound transport for the administrative witness described
// by ADR-018. It presents a dedicated Cloudflare Access service token, but
// cannot establish the Access policy, secret custody or the remote Worker.
// Production and Lambda remain refused until those controls are provisioned.
import { capturePlainData } from '../plain-data.mjs';
import { captureAdministrativeWitnessRequest } from './administrative-witness-state.mjs';
import { parseStrictJson } from './strict-json.mjs';

const unavailable = () => new Error('cloudflare witness client unavailable');
const branded = new WeakMap();
const clientId = /^[0-9a-f]{32}\.access$/;
const legacySecret = /^[0-9a-f]{64}$/i;
const currentSecret = /^cfast_[A-Za-z0-9]{48}$/;

function activeLaboratory() {
  return process.env.NODE_ENV === 'test' && !process.env.AWS_LAMBDA_FUNCTION_NAME;
}

function activeOperational() {
  return process.env.NODE_ENV === 'production' && Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);
}

function endpoint(value) {
  if (typeof value !== 'string') throw unavailable();
  let url;
  try { url = new URL(value); } catch { throw unavailable(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      url.pathname !== '/v1/witness/exchange' || url.search || url.hash || url.href !== value) throw unavailable();
  return value;
}

async function responseBytes(response, maxBytes) {
  if (!(response instanceof Response) || response.status !== 200 || !response.body ||
      typeof response.body.getReader !== 'function' || response.headers.has('content-encoding') ||
      response.headers.has('transfer-encoding') ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers.get('content-type') ?? '')) {
    void response?.body?.cancel?.().catch(() => {});
    throw unavailable();
  }
  const declared = response.headers.get('content-length');
  if (declared !== null && (!/^(0|[1-9][0-9]*)$/.test(declared) || Number(declared) > maxBytes)) {
    void response.body.cancel().catch(() => {});
    throw unavailable();
  }
  const expected = declared === null ? null : Number(declared);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (!item || typeof item.done !== 'boolean') throw unavailable();
      if (item.done) break;
      if (!(item.value instanceof Uint8Array)) throw unavailable();
      size += item.value.byteLength;
      if (size > maxBytes) throw unavailable();
      chunks.push(Buffer.from(item.value));
    }
  } catch {
    await reader.cancel().catch(() => {});
    throw unavailable();
  }
  if (size < 1 || (expected !== null && size !== expected)) throw unavailable();
  return Buffer.concat(chunks, size);
}

function envelope(value) {
  let captured;
  try { captured = capturePlainData(value, ['response', 'signature']); } catch { throw unavailable(); }
  if (Object.keys(captured).length !== 2 || typeof captured.signature !== 'string' ||
      !/^[A-Za-z0-9_-]{86}$/.test(captured.signature)) throw unavailable();
  const signature = Buffer.from(captured.signature, 'base64url');
  if (signature.length !== 64 || signature.toString('base64url') !== captured.signature) throw unavailable();
  return Object.freeze({ response: captured.response, signature: captured.signature });
}

export function createExperimentalCloudflareWitnessClient(options) {
  return createCloudflareWitnessClient(options, activeLaboratory, 'experimental');
}

export function createOperationalCloudflareWitnessClient(options) {
  return createCloudflareWitnessClient(options, activeOperational, 'operational');
}

function createCloudflareWitnessClient(options, runtimeAllowed, mode) {
  let input;
  try { input = capturePlainData(options, ['endpoint', 'serviceTokenClientId',
    'serviceTokenClientSecret', 'timeoutMs', 'maxResponseBytes']); } catch { throw unavailable(); }
  if (!runtimeAllowed() || Object.keys(input).length !== 5 ||
      !clientId.test(input.serviceTokenClientId ?? '') ||
      !(legacySecret.test(input.serviceTokenClientSecret ?? '') ||
        currentSecret.test(input.serviceTokenClientSecret ?? '')) ||
      !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 10000 ||
      !Number.isSafeInteger(input.maxResponseBytes) || input.maxResponseBytes < 256 ||
      input.maxResponseBytes > 16384 || typeof globalThis.fetch !== 'function') throw unavailable();
  const target = endpoint(input.endpoint);
  let closed = false;
  let busy = false;
  let uncertain = false;
  let activeController;
  let activeDone;

  const client = Object.freeze({
    async exchange(rawRequest, context) {
      let request;
      let invocation;
      try {
        request = captureAdministrativeWitnessRequest(rawRequest);
        invocation = capturePlainData(context, ['signal']);
      } catch { throw unavailable(); }
      if (!runtimeAllowed() || closed || busy || Object.keys(invocation).length !== 1 ||
          !(invocation.signal instanceof AbortSignal) || invocation.signal.aborted ||
          (uncertain && request.request !== 'observe')) throw unavailable();
      const body = JSON.stringify(request);
      const controller = new AbortController();
      activeController = controller;
      busy = true;
      let finish;
      activeDone = new Promise(resolve => { finish = resolve; });
      const abort = () => controller.abort();
      invocation.signal.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, input.timeoutMs);
      let dispatched = false;
      try {
        dispatched = true;
        const response = await globalThis.fetch(target, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'cache-control': 'no-store',
            'content-type': 'application/json',
            'cf-access-client-id': input.serviceTokenClientId,
            'cf-access-client-secret': input.serviceTokenClientSecret,
          },
          body,
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal: controller.signal,
        });
        const bytes = await responseBytes(response, input.maxResponseBytes);
        if (!runtimeAllowed() || closed || controller.signal.aborted || invocation.signal.aborted) throw unavailable();
        const result = envelope(parseStrictJson(bytes, { maxBytes: input.maxResponseBytes, maxDepth: 16 }));
        uncertain = false;
        return result;
      } catch {
        if (dispatched && request.request !== 'observe') uncertain = true;
        throw unavailable();
      } finally {
        clearTimeout(timer);
        invocation.signal.removeEventListener('abort', abort);
        controller.abort();
        busy = false;
        activeController = undefined;
        finish();
        activeDone = undefined;
      }
    },
    status() {
      return Object.freeze({ closed, busy, uncertain, production: mode === 'operational',
        admission: false, ack: false, send: false });
    },
    async closeAndWait() {
      closed = true;
      activeController?.abort();
      const pending = activeDone;
      if (pending) await pending;
      return Object.freeze({ closed: true, uncertain, production: mode === 'operational',
        admission: false, ack: false, send: false });
    },
  });
  branded.set(client, mode);
  return client;
}

export function isExperimentalCloudflareWitnessClient(value) {
  return branded.get(value) === 'experimental';
}

export function isOperationalCloudflareWitnessClient(value) {
  return branded.get(value) === 'operational';
}
