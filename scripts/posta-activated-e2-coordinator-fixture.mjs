// Fixture-only selected Node entry. FD6 proves a snapshot-only receipt session;
// FD7 remains deny-only and never opens a database or a send scope.
import {checkLive,observation,reportRevocation} from './posta-activated-e2-boundary.mjs';
import {closeOperationalDomainChannel, loadOperationalDomainCoordinatorChannel,
  runOperationalDomainRequestLoop} from '/workspace/server/intake/operational-domain-channel.mjs';
import {campaignRevisionOperationIdValid, campaignRevisionWriteOperation,
  captureCampaignRevisionWritePayload} from '/workspace/server/campaign-revision-write-contract.mjs';

const fail=()=>{throw new Error('Activated E2 coordinator fixture unavailable');};
if(observation!==true)fail();
const channel=loadOperationalDomainCoordinatorChannel();
let revoked=false,denied=false;
const observe=()=>{
  if(revoked)return false;
  try{
    checkLive();
    return true;
  }catch{
    revoked=true;
    closeOperationalDomainChannel(channel);
    reportRevocation();
    return false;
  }
};
const watch=setInterval(observe,100);
try{
  await runOperationalDomainRequestLoop(channel,request=>{
    if(!observe())fail();
    const payload=request.payload;
    if(request.operation!==campaignRevisionWriteOperation||
       !campaignRevisionOperationIdValid(request.operationId)||
       typeof request.session!=='string'||!/^[a-f0-9]{64}$/.test(request.session)||
       !payload||Object.keys(payload).length!==2||payload.campaign!=='campaign'||
       captureCampaignRevisionWritePayload(payload.request).action!=='review')fail();
    console.log(JSON.stringify({protocol:'POSTA_CLOSED_E2_FD7_DENIAL_V1',role:'coordinator',
      pid:process.pid,operationId:request.operationId,operation:request.operation,status:503,
      sqliteOpened:false,authorityCurrent:false,send:false}));
    denied=true;
    fail();
  });
}catch(error){if(!denied)throw error;}
finally{clearInterval(watch);}
