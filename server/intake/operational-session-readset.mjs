// Fixed read-only authorization from the private gateway. Ordered equality
// proofs establish absence/uniqueness; every returned physical row is checked
// against its authenticated primary leaf by the gateway. No SQL result or
// caller-provided public user is accepted as evidence here.
import {captureMainCheckpointV2ReadRoots,describeMainCheckpointV2ReadRoots,pageMainCheckpointV2ReadSet} from './main-checkpoint-v2-gateway.mjs';
import {validOperationalOwnerEmail} from './operational-consent-domain.mjs';
const fail=()=>{throw new Error('Operational session read-set unavailable.');};
const indexes=['read_sessions_token_v1','read_users_id_v1','read_tenants_id_v1'];
const text=value=>({type:'text',value:Buffer.from(value,'utf8')});
function fields(item,names){
 const row=Object.create(null);
 for(const cell of item.cells){
  if(!names.includes(cell.name))continue;
  if(Object.hasOwn(row,cell.name))fail();
  if(cell.type==='text'){
   const bytes=Buffer.from(cell.value),value=bytes.toString('utf8');
   if(!Buffer.from(value,'utf8').equals(bytes))fail();row[cell.name]=value;
  }else if(cell.type==='integer'){
   const value=Buffer.from(cell.value).toString('ascii');
   if(!/^(0|-?[1-9][0-9]*)$/.test(value)||!Number.isSafeInteger(Number(value)))fail();row[cell.name]=Number(value);
  }else if(cell.type==='null')row[cell.name]=null;
  else fail();
 }
 if(names.some(name=>!Object.hasOwn(row,name)))fail();
 return row;
}
export function inspectOperationalSessionReadSet(gateway,expectedRoot,anchor,token,now){
 if(!Number.isSafeInteger(now)||!validOperationalOwnerEmail(anchor.ownerEmail))fail();
 const receipt=captureMainCheckpointV2ReadRoots(gateway,{expectedGlobalRoot:expectedRoot});
 const roots=describeMainCheckpointV2ReadRoots(gateway,receipt);
 // Historical partial catalogues retain the full-audit path. Missing index
 // evidence never means the session or its owner is absent.
 if(!indexes.every(id=>roots.indexes.some(index=>index.id===id)))return undefined;
 const one=(indexId,value,names)=>{
  if(typeof value!=='string')fail();
  const page=pageMainCheckpointV2ReadSet(gateway,{expectedGlobalRoot:expectedRoot,indexId,cells:[text(value)],limit:2});
  if(!page.complete||page.nextCursor!==null||page.cardinality>1||page.items.length>1||page.items.some(item=>item.count!==1))fail();
  if(page.cardinality!==page.items.length)fail();
  return page.items.length?fields(page.items[0],names):null;
 };
 let user=null,expiresAt=0;
 // Preserve the legacy cookie grammar; arbitrary valid historic tokens do not
 // have to match the new random 64-hex format.
 if(typeof token==='string'&&token&&!Array.from(token).some(char=>char.charCodeAt(0)<=32||char.charCodeAt(0)===127)){
  const session=one(indexes[0],token,['token','user','expires']);
  if(session){
   if(session.token!==token||typeof session.user!=='string'||!Number.isSafeInteger(session.expires))fail();
   if(session.expires>now){
    expiresAt=session.expires;
    const owner=one(indexes[1],session.user,['id','tenant','email','name']);
    if(owner){
     if(owner.id!==session.user||typeof owner.tenant!=='string')fail();
     const tenant=one(indexes[2],owner.tenant,['id','name','demo']);
     if(tenant){
      if(tenant.id!==owner.tenant||typeof owner.email!=='string'||typeof owner.name!=='string'||typeof tenant.name!=='string')fail();
      if(owner.tenant!==anchor.tenantId||tenant.demo!==0||owner.email.toLowerCase()!==anchor.ownerEmail)throw Object.assign(new Error('Autenticação indisponível.'),{status:403});
      user=Object.freeze({id:owner.id,name:owner.name,email:owner.email,tenant:owner.tenant,demo:false,workspace:tenant.name});
     }
    }
   }
  }
 }
 if(describeMainCheckpointV2ReadRoots(gateway,receipt).globalRoot!==expectedRoot)fail();
 if(user&&expiresAt<=Date.now())user=null;
 return Object.freeze({user,demoAvailable:false,registrationAvailable:false});
}
