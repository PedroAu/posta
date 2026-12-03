// Observation bookkeeping only. A complete HTTP 200 is evidence of a response,
// not an independent journal audit or proof that an earlier lost reply committed.
export function createControlProbeObservations(){
 const previous=new Map();
 return Object.freeze({record(operationId,status,error){
  if(operationId===undefined)return {controlAttempt:null,retryAttempt:null,priorHttpSuccessObserved:null,httpSuccessObserved:null,retryAfterObservedSuccess:null};
  const old=previous.get(operationId)??{attempts:0,success:false};
  const success=status===200&&error===null;
  previous.set(operationId,{attempts:old.attempts+1,success:old.success||success});
  return {controlAttempt:old.attempts+1,retryAttempt:old.attempts>0,priorHttpSuccessObserved:old.success,httpSuccessObserved:success,retryAfterObservedSuccess:old.attempts>0&&old.success};
 }});
}
