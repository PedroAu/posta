import assert from "node:assert/strict";
import test from "node:test";
import { createOperationalApplication } from "../server/operational-application.mjs";
import { captureOperationalScheduleRequest } from "../server/intake/operational-schedule-domain.mjs";
import { runOperationalDomainRequestLoop } from "../server/intake/operational-domain-channel.mjs";
import { domainChannelPair } from "./helpers/domain-channel-pair.mjs";

test("QA malformed unauthenticated schedule payload is 400 and cannot retire the domain channel", async () => {
  const previous=process.env.POSTA_TEST_SLICE;
  process.env.POSTA_TEST_SLICE="1";
  const pair=domainChannelPair();
  let authenticated=0;
  const loop=runOperationalDomainRequestLoop(pair.coordinator,request=>{
    captureOperationalScheduleRequest(request);
    authenticated++;
    throw Object.assign(new Error("invalid session"),{status:401});
  }).catch(error=>error);
  const app=createOperationalApplication({channel:pair.application,appUrl:"http://127.0.0.1:4311"});
  const server=app.listen(0,"127.0.0.1");
  await new Promise(resolve=>server.once("listening",resolve));
  try {
    const url=`http://127.0.0.1:${server.address().port}/api/campaigns/c/schedule-operations/11111111-1111-4111-8111-111111111111`;
    const headers={origin:"http://127.0.0.1:4311",cookie:"posta_session=not-a-real-session","content-type":"application/json"};
    const invalid={action:"cancel",intentId:"intent",extra:true};
    const response=await fetch(url,{method:"POST",headers,body:JSON.stringify(invalid)});
    assert.equal(response.status,400);
    assert.equal(authenticated,0);
    const next=await fetch(url,{headers});
    assert.equal(next.status,401);
    assert.equal(authenticated,1);
  } finally {
    pair.close();await loop;
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    if(previous===undefined)delete process.env.POSTA_TEST_SLICE;else process.env.POSTA_TEST_SLICE=previous;
  }
});
