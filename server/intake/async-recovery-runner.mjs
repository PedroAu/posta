// Experimental bounded replay runner. This is not a production bootstrap:
// caller-supplied authorities and locks do not prove host fencing, nor does a
// successful pass grant an HTTP acknowledgement or prove global recovery.
import { createUnsubscribeReplay } from './replay.mjs';
import { randomUUID } from 'node:crypto';
import { createSnsReplay } from './sns-replay.mjs';
import { requireSynchronousGuard } from './guard-result.mjs';
import { listCandidatePendingInReceiptOrder, verifyCandidateReceiptOrderSchema } from './spool-sequence-candidate.mjs';

export function createAsyncRecoveryRunner(options) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('async recovery unavailable');
  const { spoolDb, mainDb, spoolStore, installationId, tenantId, policyVersion, policy, clock,
    withIdentityLock, withAsyncIdentityLock, mainTransactionRunner, spoolTransactionRunner,
    verifySns, batchSize, withGlobalLock, internalReplayBarrier, orderedSpool = false, candidateProvenance = false } = options || {};
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 100 || typeof withGlobalLock !== 'function') throw new Error('async recovery unavailable');
  if (typeof withAsyncIdentityLock !== 'function') throw new Error('async recovery unavailable');
  if (typeof orderedSpool !== 'boolean' || typeof candidateProvenance !== 'boolean') throw new Error('async recovery unavailable');
  let assertGlobalHeld = () => { throw new Error('async recovery unavailable'); };
  const guardedIdentityLock = (id, callback) => withAsyncIdentityLock(id, capability => {
    assertGlobalHeld();
    if (typeof capability?.assertHeld !== 'function') throw new Error('async recovery unavailable');
    return callback({ assertHeld() {
      assertGlobalHeld();
      requireSynchronousGuard(capability.assertHeld(), 'async recovery unavailable', false);
      assertGlobalHeld();
      return true;
    } });
  });
  const shared = { spoolDb, mainDb, spoolStore, installationId, tenantId, policyVersion, clock,
    withIdentityLock, withAsyncIdentityLock: guardedIdentityLock, mainTransactionRunner, spoolTransactionRunner, candidateProvenance };
  const unsubscribe = createUnsubscribeReplay({ ...shared, policy });
  const sns = createSnsReplay({ ...shared, verifySns });
  let busy = false;
  let poisoned = false;
  let closed = false;
  let active = null;
  async function drain() {
    if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || closed || busy || poisoned || spoolDb.isTransaction !== false || mainDb.isTransaction !== false) throw new Error('async recovery unavailable');
    busy = true;
    let finish;
    active = new Promise(resolve => { finish = resolve; });
    let accepting = true, calls = 0, completed = false, work, expected;
    try {
      const result = await withGlobalLock(capability => {
        if (!accepting || ++calls !== 1 || typeof capability?.assertHeld !== 'function') throw new Error('async recovery unavailable');
        const held = () => {
          if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || !accepting || closed) throw new Error('async recovery unavailable');
          requireSynchronousGuard(capability.assertHeld(), 'async recovery unavailable');
        };
        assertGlobalHeld = held;
        work = (async () => {
      held();
      const assertNoBlockers = () => {
        // Conflicts do not have a resolution state yet, so any conflict in
        // this spool blocks all replay, including after process restart.
        // These reads do not establish global exclusion across awaits; a real
        // continuous host fence and coordinated writers remain prerequisites.
        const conflicts = internalReplayBarrier
          ? spoolDb.prepare("SELECT 1 FROM intake_spool_conflicts WHERE delivery<>? OR detected_at<>'POSTA_INTERNAL_REPLAY_BARRIER_V1' LIMIT 1").get(internalReplayBarrier)
          : spoolDb.prepare('SELECT 1 FROM intake_spool_conflicts LIMIT 1').get();
        if (spoolDb.prepare("SELECT 1 FROM intake_spool_intents WHERE state='quarantine' LIMIT 1").get() || conflicts) throw new Error('async recovery blocked');
      };
      assertNoBlockers();
      // A bounded scan avoids starving an ingress process. The replay itself
      // revalidates each record under its identity lock and journal.
      let rows;
      if (orderedSpool) {
        const marker=`posta_order_${randomUUID().replaceAll('-','')}`;
        spoolDb.exec('BEGIN');
        try {
          spoolDb.exec(`SAVEPOINT ${marker}`);
          held();
          spoolDb.exec(`RELEASE SAVEPOINT ${marker}; SAVEPOINT ${marker}`);
          verifyCandidateReceiptOrderSchema(spoolDb);
          rows=listCandidatePendingInReceiptOrder(spoolDb,{installationId,tenantId,limit:batchSize});
          held();
          spoolDb.exec(`RELEASE SAVEPOINT ${marker}; SAVEPOINT ${marker}`);
          spoolDb.exec('COMMIT');
        } catch (error) {
          try { spoolDb.exec(`ROLLBACK TO SAVEPOINT ${marker}; RELEASE SAVEPOINT ${marker}; ROLLBACK`); } catch { /* Never roll back a replacement transaction. */ }
          throw error;
        }
      } else rows = spoolDb.prepare("SELECT id,kind FROM intake_spool_intents WHERE installation=? AND tenant=? AND state='pending' ORDER BY created_at,id LIMIT ?").all(installationId, tenantId, batchSize);
      let examined = 0;
      let applied = 0;
      let quarantined = 0;
      let deferred = 0;
      let deferredReason;
      for (const row of rows) {
        held();
        assertNoBlockers();
        if (closed || typeof row.id !== 'string' || !row.id || !['unsubscribe', 'sns'].includes(row.kind)) throw new Error('async recovery unavailable');
        examined++;
        const outcome = await (row.kind === 'unsubscribe' ? unsubscribe : sns).replayAsync(row.id);
        held();
        if (closed) throw new Error('async recovery unavailable');
        if (outcome?.clean !== false || outcome?.httpAcknowledgementPermitted !== false) throw new Error('async recovery unavailable');
        if (outcome.status === 'quarantine') { quarantined++; break; }
        else if (outcome.status === 'deferred') {
          if (!['provider_mapping_unavailable', 'verifier_unavailable'].includes(outcome.reason)) throw new Error('async recovery unavailable');
          deferred++; deferredReason = outcome.reason; break;
        }
        else if (['applied', 'already-applied'].includes(outcome.status)) applied++;
        else throw new Error('async recovery unavailable');
      }
      held();
      if (!deferred && !quarantined) assertNoBlockers();
      // Observe the remaining scoped spool under the same held guard as the
      // replay. This is a local snapshot, not a fence against later ingress.
      // Blocked passes never claim that recovery is complete.
      const remaining = deferred || quarantined ? undefined : Boolean(spoolDb.prepare("SELECT 1 FROM intake_spool_intents WHERE installation=? AND tenant=? AND state='pending' LIMIT 1").get(installationId, tenantId));
      held();
      expected = Object.freeze({ examined, applied, quarantined, ...(deferred ? { deferred, deferredReason } : {}), ...(remaining === undefined ? {} : { remaining }), clean: false, httpAcknowledgementPermitted: false });
      completed = true;
      return expected;
        })();
        work.catch(() => {});
        return work;
      });
      if (calls !== 1 || !completed || result !== expected || closed || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('async recovery unavailable');
      return expected;
    } catch {
      poisoned = true;
      throw new Error('async recovery requires reconciliation');
    } finally {
      accepting = false;
      // A broken lock can discard its callback promise. Never permit a second
      // drain or close its resources until that in-flight work has settled.
      if (work) await work.catch(() => {});
      assertGlobalHeld = () => { throw new Error('async recovery unavailable'); };
      busy = false; active = null; finish();
    }
  }
  return Object.freeze({
    drain,
    status() { return Object.freeze({ busy, poisoned, closed, clean: false, httpAcknowledgementPermitted: false }); },
    async close() { closed = true; if (active) await active; },
  });
}
