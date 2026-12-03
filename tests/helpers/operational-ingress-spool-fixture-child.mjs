// Linux socketpair + local ordered-spool candidate; never imported by runtime.
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { rmSync } from 'node:fs';
import { privateIntakeFixture } from './private-intake-fixture.mjs';
import { syntheticSnsSignature } from './synthetic-sns-signature.mjs';
import { createSnsNotificationVerifier, verifySnsNotificationBody, closeSnsNotificationVerifier } from '../../server/intake/sns-notification-verifier.mjs';
import { createDurableSnsIngress } from '../../server/intake/durable-sns-ingress.mjs';
import { claimPrivateConfirmedIntakePersistence, consumePrivateConfirmedIntakePersistence } from '../../server/intake/private-async-spool.mjs';
import { createOperationalIngressStagingFixture, submitOperationalIngressStaging, readOperationalIngressStaging, takeOperationalIngressStagedBody, finishOperationalIngressStagingClosed, closeOperationalIngressChannel } from '../../server/intake/operational-ingress-staging-channel.mjs';

if (process.env.NODE_ENV !== 'test' || process.platform !== 'linux' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('fixture unavailable');
const signature = syntheticSnsSignature();
const verifier = createSnsNotificationVerifier({ ...signature, fetchCertificate: async () => new Response(signature.certificate) });
const verifySns = async message => { await verifySnsNotificationBody(verifier, Buffer.from(JSON.stringify(message))); };
let fixture = privateIntakeFixture({ ordered: true, verifySns });
const directory = dirname(fixture.spoolPath);
const genesis = fixture.genesis;
const coordinator = createOperationalIngressStagingFixture(32, 'coordinator');
const receiver = createOperationalIngressStagingFixture(33, 'receiver');

async function accept(kind, body, expectFailure = false) {
  const local = (async () => {
    const stage = await readOperationalIngressStaging(coordinator);
    const value = takeOperationalIngressStagedBody(coordinator, stage);
    let outcome;
    try {
      if (value.kind === 'unsubscribe') {
        const token = new TextDecoder('utf-8', { fatal: true }).decode(value.body);
        const result = await fixture.coordinator.submitUnsubscribe(token);
        outcome = consumePrivateConfirmedIntakePersistence(
          claimPrivateConfirmedIntakePersistence(fixture.coordinator, result), fixture.coordinator, 'unsubscribe');
      } else {
        const ingress = createDurableSnsIngress({ coordinator: fixture.coordinator });
        try { outcome = await ingress.submitBody(value.body); }
        finally { ingress.close(); }
      }
    } catch (error) {
      if (!expectFailure) throw error;
      return null;
    } finally {
      await finishOperationalIngressStagingClosed(coordinator, stage);
    }
    return outcome;
  })();
  const [outcome, response] = await Promise.all([local, submitOperationalIngressStaging(receiver, kind, body)]);
  assert.deepEqual(response, { staged: true, httpStatus: 503, ack: false, deletePermitted: false, send: false });
  if (expectFailure) { assert.equal(outcome, null); return 'uncertain'; }
  assert.equal(outcome.persistenceConfirmed, true);
  assert.equal(outcome.clean, false);
  assert.equal(outcome.httpAcknowledgementPermitted, false);
  return outcome.status;
}

try {
  const token = Buffer.from('fixture-secret-token');
  const sns = Buffer.from(JSON.stringify(signature.envelope()));
  assert.equal(await accept('unsubscribe', token), 'persisted');
  assert.equal(await accept('sns', sns), 'persisted');
  await fixture.coordinator.close();
  fixture.external.close();
  fixture = privateIntakeFixture({ ordered: true, verifySns }, { dir: directory, genesis });
  assert.equal(await accept('unsubscribe', token), 'duplicate');
  assert.equal(await accept('sns', sns), 'duplicate');
  await fixture.coordinator.close();
  fixture.external.close();
  rmSync(directory, { recursive: true, force: true });
  fixture = privateIntakeFixture({ ordered: true, verifySns });
  fixture.fail('intent');
  assert.equal(await accept('unsubscribe', token, true), 'uncertain');
  console.log(JSON.stringify({ stageSocketpair: true, localSpoolReopened: true, rsaFixture: true,
    statuses: ['persisted', 'persisted', 'duplicate', 'duplicate', 'uncertain'], httpStatus: 503,
    productionAuthority: false, recoveryValidated: false, acknowledgement: false, send: false }));
} finally {
  closeOperationalIngressChannel(coordinator);
  closeOperationalIngressChannel(receiver);
  closeSnsNotificationVerifier(verifier);
  await fixture.coordinator.close();
  fixture.external.close();
  rmSync(directory, { recursive: true, force: true });
  rmSync(dirname(fixture.spoolPath), { recursive: true, force: true });
}
