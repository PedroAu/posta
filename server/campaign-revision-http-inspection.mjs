import {randomUUID} from 'node:crypto';
import {campaignRevisionInspectOperation, readCampaignRevisionInspection,
  validCampaignRevisionInspectId} from './campaign-approval-inspection-contract.mjs';

const unavailable={error:'Operação indisponível.'};

export function readOperationalSessionCookie(header){
  const cookies=(header??'').split(';').map(value=>value.trim())
    .filter(value=>value.startsWith('posta_session='));
  if(cookies.length>1)return null;
  if(!cookies.length)return '';
  try{return decodeURIComponent(cookies[0].slice('posta_session='.length));}
  catch{return null;}
}

export async function inspectCampaignRevisionHttp({campaign,revision,session,queued,requestDomain}){
  if(queued>=32)return {status:503,body:unavailable};
  if(!validCampaignRevisionInspectId(campaign)||!validCampaignRevisionInspectId(revision))
    return {status:400,body:{error:'Operação inválida.'}};
  if(session===null)return {status:400,body:{error:'Sessão inválida.'}};
  if(!session||typeof session!=='string'||Buffer.byteLength(session)>4096)
    return {status:401,body:{error:'Sessão indisponível.'}};
  try{
    const response=await requestDomain({operation:campaignRevisionInspectOperation,
      operationId:randomUUID(),session,payload:{campaign,revision}});
    if(response.status!==200)return {
      status:[400,401,403,404].includes(response.status)?response.status:503,body:unavailable,
    };
    return {status:200,body:readCampaignRevisionInspection(response.result,revision)};
  }catch{return {status:503,body:unavailable};}
}
