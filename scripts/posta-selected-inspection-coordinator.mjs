// Selected fixture only. Every projection is bound to the authenticated immutable genesis.
import {createHash} from 'node:crypto';
import {openSelectedReadOnly} from 'node:sqlite';
import {checkLive, observation, reportRevocation, verifiedInspection} from './posta-activated-e2-boundary.mjs';
import {closeOperationalDomainChannel, loadOperationalDomainCoordinatorChannel,
  runOperationalDomainRequestLoop} from '/workspace/server/intake/operational-domain-channel.mjs';
import {authorizeOperationalQueueRequest, captureOperationalQueueRequest,
  inspectOperationalQueueRequest} from '/workspace/server/intake/operational-queue-domain.mjs';
import {campaignRevisionInspectOperation} from '/workspace/server/campaign-approval-inspection-contract.mjs';
import {consentDomainFailure} from '/workspace/server/intake/operational-consent-domain.mjs';

const fail=()=>{throw consentDomainFailure(503);};
const policy=verifiedInspection();
if(typeof observation?.observe!=='function'||!policy.head||policy.tenantId!=='tenant'||
    policy.ownerEmail!=='owner@example.invalid'||policy.actor!=='actor')fail();
const db=openSelectedReadOnly();
db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=0');
function audit(){
  if(verifiedInspection()!==policy||db.prepare('PRAGMA query_only').get().query_only!==1||
     db.prepare('PRAGMA trusted_schema').get().trusted_schema!==0||
     db.prepare('PRAGMA journal_mode').get().journal_mode!=='delete')fail();
  const [head,...extra]=db.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_head').all();
  if(!head||extra.length||Object.keys(head).some(field=>head[field]!==policy.head[field]))fail();
}
function transaction(read){
  db.exec('BEGIN');
  try{
    audit();
    const result=read();
    audit();
    return result;
  }finally{if(db.isTransaction)db.exec('ROLLBACK');}
}
transaction(()=>{});
console.log(JSON.stringify({protocol:'POSTA_SELECTED_READ_ONLY_V1',pid:process.pid,sqliteQueryOnly:true}));
const channel=loadOperationalDomainCoordinatorChannel();
let waiting=false,closed=false;
function check(){
  if(closed)fail();
  checkLive(waiting);
}
const watch=setInterval(()=>{
  if(closed)return;
  try{check();}
  catch{
    closed=true;
    closeOperationalDomainChannel(channel);
    reportRevocation();
  }
},100);
try{
  await runOperationalDomainRequestLoop(channel,async input=>{
    check();
    if(input.operation!==campaignRevisionInspectOperation)fail();
    const request=captureOperationalQueueRequest(input);
    function owner(){
      const user=authorizeOperationalQueueRequest(db,policy,request);
      if(user.actor!==policy.actor)throw consentDomainFailure(403);
    }
    transaction(owner);
    const digest=createHash('sha256').update(JSON.stringify(request)).digest('hex');
    waiting=true;
    try{await observation.observe(digest,check);}
    finally{waiting=false;}
    check();
    const result=transaction(()=>{
      owner();
      return inspectOperationalQueueRequest(db,policy,request);
    });
    check();
    return result;
  });
}catch(error){
  if(!closed)throw error;
}finally{
  clearInterval(watch);
  observation.close();
  db.close();
}
