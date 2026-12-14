import {campaignRevisionOperationIdValid, campaignRevisionWriteOperation,
  captureCampaignRevisionWritePayload, decodeCampaignRevisionWriteReply} from './campaign-revision-write-contract.mjs';
import {validCampaignRevisionInspectId} from './campaign-approval-inspection-contract.mjs';

const unavailable={error:'Operação indisponível.'};

export async function writeCampaignRevisionHttp({campaign,operationId,session,body,queued,requestDomain}){
  if(queued>=32)return {status:503,body:unavailable};
  if(!validCampaignRevisionInspectId(campaign)||!campaignRevisionOperationIdValid(operationId))
    return {status:400,body:{error:'Operação inválida.'}};
  if(session===null)return {status:400,body:{error:'Sessão inválida.'}};
  if(!session||typeof session!=='string'||Buffer.byteLength(session)>4096)
    return {status:401,body:{error:'Sessão indisponível.'}};
  let request;
  try{request=captureCampaignRevisionWritePayload(body);}
  catch{return {status:400,body:{error:'Pedido inválido.'}};}
  try{
    const response=await requestDomain({operation:campaignRevisionWriteOperation,
      operationId,session,payload:{campaign,request}});
    if(response.status!==200)return {
      status:[400,401,403].includes(response.status)?response.status:503,
      body:unavailable,operationId,
    };
    const result=decodeCampaignRevisionWriteReply(response.result,request);
    return {status:result.status,body:result.body,operationId};
  }catch{return {status:503,body:unavailable,operationId};}
}
