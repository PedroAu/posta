// Cold-start bootstrap for the operational authority mediator. Immutable
// plans, bundles and public keys are packaged with the Lambda version; only
// Cloudflare Access transport credentials are supplied at runtime. A failed
// initialization is never retried by the same warm instance.
import { createPublicKey, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createOperationalCloudflareWitnessClient } from './experimental-cloudflare-witness-client.mjs';
import { createOperationalSignedWitness } from './experimental-signed-witness.mjs';
import { resolveOperationalUnifiedWitnessBindings } from './experimental-unified-witness-bindings.mjs';
import { createOperationalUnifiedMediatorRuntime } from './operational-unified-mediator-runtime.mjs';
import { parseStrictJson } from './strict-json.mjs';

const unavailable = () => Object.freeze({
  statusCode: 503,
  headers: Object.freeze({ 'content-type': 'application/json', 'cache-control': 'no-store' }),
  body: '{"error":"unavailable"}',
});
const artifactFields = ['mainPlanBytes', 'dlqPlanBytes', 'mainBundleBytes', 'dlqBundleBytes',
  'administrativePublicKeyPem', 'mainWitnessPublicKeyPem', 'dlqWitnessPublicKeyPem'];
const environmentFields = ['mainWitnessEndpoint', 'mainServiceTokenClientId',
  'mainServiceTokenClientSecret', 'mainWitnessId', 'dlqWitnessEndpoint',
  'dlqServiceTokenClientId', 'dlqServiceTokenClientSecret', 'dlqWitnessId'];

function exact(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== [...fields].sort().join(',')) {
    throw new Error('operational mediator bootstrap unavailable');
  }
  return value;
}

function publicKey(pem) {
  if (typeof pem !== 'string' || Buffer.byteLength(pem) < 1 || Buffer.byteLength(pem) > 4096) {
    throw new Error('operational mediator bootstrap unavailable');
  }
  const key = createPublicKey(pem);
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') {
    throw new Error('operational mediator bootstrap unavailable');
  }
  return key;
}

function samePublicKey(left, right) {
  const a = left.export({ type: 'spki', format: 'der' });
  const b = right.export({ type: 'spki', format: 'der' });
  return a.length === b.length && timingSafeEqual(a, b);
}

function plan(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > 16384) {
    throw new Error('operational mediator bootstrap unavailable');
  }
  return parseStrictJson(Buffer.from(bytes), { maxBytes: 16384, maxDepth: 16 });
}

export async function createOperationalMediatorLambdaBootstrap(options) {
  if (process.env.NODE_ENV !== 'production' || !process.env.AWS_LAMBDA_FUNCTION_NAME) {
    throw new Error('operational mediator bootstrap unavailable');
  }
  const input = exact(options, ['artifacts', 'environment']);
  const artifacts = exact(input.artifacts, artifactFields);
  const environment = exact(input.environment, environmentFields);
  if (environment.mainWitnessEndpoint === environment.dlqWitnessEndpoint ||
      environment.mainServiceTokenClientId === environment.dlqServiceTokenClientId ||
      environment.mainServiceTokenClientSecret === environment.dlqServiceTokenClientSecret ||
      environment.mainWitnessId === environment.dlqWitnessId) {
    throw new Error('operational mediator bootstrap unavailable');
  }
  let mainClient;
  let dlqClient;
  let mainWitness;
  let dlqWitness;
  try {
    mainClient = createOperationalCloudflareWitnessClient({
      endpoint: environment.mainWitnessEndpoint,
      serviceTokenClientId: environment.mainServiceTokenClientId,
      serviceTokenClientSecret: environment.mainServiceTokenClientSecret,
      timeoutMs: 5000,
      maxResponseBytes: 16384,
    });
    dlqClient = createOperationalCloudflareWitnessClient({
      endpoint: environment.dlqWitnessEndpoint,
      serviceTokenClientId: environment.dlqServiceTokenClientId,
      serviceTokenClientSecret: environment.dlqServiceTokenClientSecret,
      timeoutMs: 5000,
      maxResponseBytes: 16384,
    });
    const mainPlan = plan(artifacts.mainPlanBytes);
    const dlqPlan = plan(artifacts.dlqPlanBytes);
    const administrativeKey = publicKey(artifacts.administrativePublicKeyPem);
    const mainWitnessKey = publicKey(artifacts.mainWitnessPublicKeyPem);
    const dlqWitnessKey = publicKey(artifacts.dlqWitnessPublicKeyPem);
    if (samePublicKey(administrativeKey, mainWitnessKey) ||
        samePublicKey(administrativeKey, dlqWitnessKey) ||
        samePublicKey(mainWitnessKey, dlqWitnessKey)) {
      throw new Error('operational mediator bootstrap unavailable');
    }
    mainWitness = createOperationalSignedWitness({
      plan: mainPlan,
      publicKey: mainWitnessKey,
      witnessId: environment.mainWitnessId,
      exchange: (request, context) => mainClient.exchange(request, context),
      timeoutMs: 6000,
    });
    dlqWitness = createOperationalSignedWitness({
      plan: dlqPlan,
      publicKey: dlqWitnessKey,
      witnessId: environment.dlqWitnessId,
      exchange: (request, context) => dlqClient.exchange(request, context),
      timeoutMs: 6000,
    });
    const bindings = await resolveOperationalUnifiedWitnessBindings({
      mainPlan,
      dlqPlan,
      mainWitness,
      dlqWitness,
      mainBundleBytes: Buffer.from(artifacts.mainBundleBytes),
      dlqBundleBytes: Buffer.from(artifacts.dlqBundleBytes),
      administrativePublicKeyPem: artifacts.administrativePublicKeyPem,
    });
    const closedTransports = await Promise.allSettled([
      mainClient?.closeAndWait(),
      dlqClient?.closeAndWait(),
    ]);
    if (closedTransports.some(result => result.status === 'rejected')) {
      throw new Error('operational mediator bootstrap unavailable');
    }
    const runtime = createOperationalUnifiedMediatorRuntime({ bindings, timeoutMs: 5000 });
    return Object.freeze({
      handler: (event, context) => runtime.handleWithDeadline(event, context),
      closeAndWait: () => runtime.closeAndWait(),
      status: () => runtime.status(),
    });
  } catch (error) {
    await Promise.allSettled([
      mainWitness?.closeAndWait(),
      dlqWitness?.closeAndWait(),
      mainClient?.closeAndWait(),
      dlqClient?.closeAndWait(),
    ]);
    throw new Error('operational mediator bootstrap unavailable', { cause: error });
  }
}

function packagedArtifacts() {
  const read = (name, limit) => {
    const bytes = readFileSync(new URL(`./operational-mediator/${name}`, import.meta.url));
    if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > limit) {
      throw new Error('operational mediator bootstrap unavailable');
    }
    return bytes;
  };
  return Object.freeze({
    mainPlanBytes: read('main-plan.json', 16384),
    dlqPlanBytes: read('dlq-plan.json', 16384),
    mainBundleBytes: read('main-bundle.json', 16384),
    dlqBundleBytes: read('dlq-bundle.json', 16384),
    administrativePublicKeyPem: read('administrative-public-key.pem', 4096).toString('utf8'),
    mainWitnessPublicKeyPem: read('main-witness-public-key.pem', 4096).toString('utf8'),
    dlqWitnessPublicKeyPem: read('dlq-witness-public-key.pem', 4096).toString('utf8'),
  });
}

function packagedEnvironment() {
  return Object.freeze({
    mainWitnessEndpoint: process.env.POSTA_MAIN_WITNESS_ENDPOINT,
    mainServiceTokenClientId: process.env.POSTA_MAIN_WITNESS_CLIENT_ID,
    mainServiceTokenClientSecret: process.env.POSTA_MAIN_WITNESS_CLIENT_SECRET,
    mainWitnessId: process.env.POSTA_MAIN_WITNESS_ID,
    dlqWitnessEndpoint: process.env.POSTA_DLQ_WITNESS_ENDPOINT,
    dlqServiceTokenClientId: process.env.POSTA_DLQ_WITNESS_CLIENT_ID,
    dlqServiceTokenClientSecret: process.env.POSTA_DLQ_WITNESS_CLIENT_SECRET,
    dlqWitnessId: process.env.POSTA_DLQ_WITNESS_ID,
  });
}

let initialization;
let initializationFailed = false;

export async function handler(event, context) {
  if (initializationFailed || process.env.NODE_ENV !== 'production' ||
      !process.env.AWS_LAMBDA_FUNCTION_NAME) return unavailable();
  try {
    initialization ??= createOperationalMediatorLambdaBootstrap({
      artifacts: packagedArtifacts(),
      environment: packagedEnvironment(),
    });
    const runtime = await initialization;
    return await runtime.handler(event, context);
  } catch {
    initializationFailed = true;
    return unavailable();
  }
}
