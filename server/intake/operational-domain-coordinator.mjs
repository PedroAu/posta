import { runOperationalDomainRequestLoop, closeOperationalDomainChannel } from "./operational-domain-channel.mjs";
import { executeOperationalPublicTokenLookup, executeOperationalPublicTokenLookupCandidateFixture, executeOperationalQueueRequest, executeOperationalQueueCleanupTick, executeOperationalAuthRequest, executeOperationalConsentRequest, executeOperationalScheduleRequest, executeOperationalScheduleTick } from "./operational-main-coordinator-context-engine.mjs";

// One admission queue owns the main connection. Each automatic step releases it
// before the next timer, so already-arriving FD7 requests can run between batches.
async function runRequests(channel, context, supervisor, diagnostics, publicTokenLookup) {
  let turn=Promise.resolve(),stopping=false;
  const serialize=action=>{
    const result=turn.then(action);
    turn=result.catch(()=>{});
    return result;
  };
  const requests=runOperationalDomainRequestLoop(channel,request=>serialize(()=>(request.operation==="intake.unsubscribe.inspect"?publicTokenLookup:request.operation?.startsWith("queue.")?executeOperationalQueueRequest:request.operation?.startsWith("auth.")?executeOperationalAuthRequest:request.operation?.startsWith("schedule.")?executeOperationalScheduleRequest:executeOperationalConsentRequest)(context,supervisor,request,diagnostics)));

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
