import {ownerTestOperation} from '../owner-test-contract.mjs';
import {campaignRevisionConflicts, campaignRevisionWriteOperation, captureCampaignRevisionWritePayload, encodeCampaignRevisionWriteReply} from '../campaign-revision-write-contract.mjs';
import {capturePlainData} from '../plain-data.mjs';
import {campaignRevisionFixtureEnabled} from './operational-campaign-revision-fixture.mjs';
import {consentDomainFailure} from './operational-consent-domain.mjs';
import {campaignRevisionInspectOperation} from '../campaign-approval-inspection-contract.mjs';
import { runOperationalDomainRequestLoop, closeOperationalDomainChannel } from "./operational-domain-channel.mjs";
import { executeSelectedRevisionInspection, executeOperationalOwnerTest, executeOperationalPublicTokenLookup, executeOperationalPublicTokenLookupCandidateFixture, executeOperationalQueueRequest, executeOperationalQueueCleanupTick, executeOperationalAuthRequest, executeOperationalConsentRequest, executeOperationalScheduleRequest, executeOperationalScheduleTick, executeOperationalCampaignRevisionFixture } from "./operational-main-coordinator-context-engine.mjs";

async function writeCampaignRevision(context, supervisor, request) {
  if (!campaignRevisionFixtureEnabled()) throw consentDomainFailure(503);
  let payload, campaign;
  try {
    const envelope = capturePlainData(request.payload, ['campaign', 'request']);
    campaign = envelope.campaign;
    payload = captureCampaignRevisionWritePayload(envelope.request);
  } catch {
    throw consentDomainFailure(400);
  }
  let outcome;
  try {
    outcome = await executeOperationalCampaignRevisionFixture(context, supervisor, {
      operationId: request.operationId, session: request.session, campaign, payload,
    });
  } catch (error) {
    if (error?.status !== 409 || error.reason !== 'request_conflict') throw error;
    outcome = {status: 409, body: campaignRevisionConflicts.request_conflict};
  }
  return encodeCampaignRevisionWriteReply(outcome, payload);
}

function selectHandler(operation, publicTokenLookup) {
  if (operation === ownerTestOperation) return executeOperationalOwnerTest;
  if (operation === 'intake.unsubscribe.inspect') return publicTokenLookup;
  if (operation === campaignRevisionWriteOperation) return writeCampaignRevision;
  if (operation === campaignRevisionInspectOperation || operation?.startsWith('queue.')) return executeOperationalQueueRequest;
  if (operation?.startsWith('auth.')) return executeOperationalAuthRequest;
  if (operation?.startsWith('schedule.')) return executeOperationalScheduleRequest;
  return executeOperationalConsentRequest;
}

// One admission queue owns the main connection. Each automatic step releases it
// before the next timer, so already-arriving FD7 requests can run between batches.
async function runRequests(channel, context, supervisor, diagnostics, publicTokenLookup) {
  let turn=Promise.resolve(),stopping=false;
  const serialize=action=>{
    const result=turn.then(action);
    turn=result.catch(()=>{});
    return result;
  };
  const requests = runOperationalDomainRequestLoop(channel, request =>
    serialize(() => selectHandler(request.operation, publicTokenLookup)(context, supervisor, request, diagnostics)));

  const automatic=(async()=>{
    while(!stopping) {
      await new Promise(resolve=>setTimeout(resolve,1000));
      if(stopping)break;
      await serialize(async()=>{
        if(stopping)return;
        try {const cleanup=await executeOperationalQueueCleanupTick(context,supervisor);if(cleanup.state==='idle'&&diagnostics)await executeOperationalScheduleTick(context,supervisor,diagnostics.channel,diagnostics.config);}
        catch(error) {
          // A business preflight rejection precedes reservation. Uncertainty
          // after reservation has no public status and terminates this generation.
          if(error.status!==409)throw error;
        }
      });
    }
  })();
  try {await Promise.race([requests,automatic]);}
  finally {
    stopping=true;
    closeOperationalDomainChannel(channel);
    await Promise.allSettled([requests,automatic,turn]);
  }
}

export function runOperationalDomainRequests(channel, context, supervisor, diagnostics) {
  return runRequests(channel, context, supervisor, diagnostics, executeOperationalPublicTokenLookup);
}

// Exercise the real FD7 request loop with the readset composition in a closed
// Linux fixture. The operational entrypoint above retains the full audit.
export function runOperationalDomainRequestsCandidateFixture(channel, context, supervisor, diagnostics) {
  if(process.platform!=='linux'||process.env.NODE_ENV!=='test'||process.env.POSTA_TEST_SLICE!=='1'||process.env.AWS_LAMBDA_FUNCTION_NAME!==undefined)throw new Error('fixture selector unavailable');
  return runRequests(channel, context, supervisor, diagnostics, executeOperationalPublicTokenLookupCandidateFixture);
}

// Pinned by the separate inspection entry only. This loop never starts queue
// maintenance, a scheduler or a sender. Login/logout are the only mutations.
export function runRevisionInspectionRequests(channel,context,supervisor,selection) {
  const scope=Object.freeze(capturePlainData(selection,['tenant','actor','campaign']));
  return runOperationalDomainRequestLoop(channel,request=>{
    if(['auth.login','auth.logout','auth.inspect'].includes(request.operation))
      return executeOperationalAuthRequest(context,supervisor,request);
    if(request.operation===campaignRevisionInspectOperation)
      return executeSelectedRevisionInspection(context,supervisor,request,scope);
    throw consentDomainFailure(403);
  });
}
