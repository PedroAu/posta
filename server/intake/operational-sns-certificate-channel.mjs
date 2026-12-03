import {randomBytes} from 'node:crypto';
import {closeSync,fstatSync,readSync,writeSync} from 'node:fs';
import {assertOperationalMainCertificateConfig,assertOperationalMainProviderConfig} from './operational-main-coordinator-context-engine.mjs';
import {operationalSupervisorCertificateSession} from './operational-supervisor-scope.mjs';
import {assertOperationalSnsCertificateMaterial} from './operational-sns-certificate-material.mjs';
import {SNS_CERTIFICATE_PROTOCOL,exactSnsCertificateFields,encodeSnsCertificateFrame,decodeSnsCertificateFrame,assertSnsCertificateUrl} from './sns-certificate-contract.mjs';
const channels=new WeakMap();let loaded=false;
const unavailable=()=>new Error('SNS certificate channel unavailable');
const delay=()=>new Promise(resolve=>setTimeout(resolve,2));
function install(fd,context,session,material,providerConfig){
 const config=assertOperationalSnsCertificateMaterial(material);
 assertOperationalMainCertificateConfig(context,config);
 const provider=assertOperationalMainProviderConfig(context,providerConfig),identity=operationalSupervisorCertificateSession(session,context);
 if(config.region!==provider.region)throw unavailable();
 const pin=fstatSync(fd,{bigint:true});if(!pin.isSocket())throw unavailable();
 const cap=Object.freeze(Object.create(null));
 channels.set(cap,{fd,dev:pin.dev,ino:pin.ino,context,session,material,provider,config,identity,sequence:0,busy:false,closed:false});return cap;
}
export function closeOperationalSnsCertificateChannel(channel){
 const state=channels.get(channel);if(!state)throw unavailable();if(!state.closed){state.closed=true;closeSync(state.fd);}
}
function check(channel,poll){
 const state=channels.get(channel);if(!state||state.closed)throw unavailable();
 try{
  const info=fstatSync(state.fd,{bigint:true});if(!info.isSocket()||info.dev!==state.dev||info.ino!==state.ino)throw unavailable();
  const config=assertOperationalSnsCertificateMaterial(state.material);assertOperationalMainCertificateConfig(state.context,config);
  const current=operationalSupervisorCertificateSession(state.session,state.context);
  if(Object.keys(state.identity).some(key=>state.identity[key]!==current[key]))throw unavailable();
  if(poll){const probe=Buffer.alloc(1);try{readSync(state.fd,probe,0,1,null);throw unavailable();}catch(error){if(!['EAGAIN','EWOULDBLOCK'].includes(error.code))throw error;}finally{probe.fill(0);}}
  return state;
 }catch{closeOperationalSnsCertificateChannel(channel);throw unavailable();}
}
export function assertOperationalSnsCertificateChannel(channel){
 const state=channels.get(channel);if(!state||state.busy)throw unavailable();check(channel,true);
 return Object.freeze({region:state.config.region,topicArn:state.provider.topicArn});
}
export function loadOperationalSnsCertificateChannel(context,session,material,providerConfig){
 if(loaded||process.platform!=='linux'||process.env.NODE_ENV!=='production'||process.env.POSTA_INTAKE_ROLE!=='coordinator'||process.env.SYSTEMD_EXEC_PID!==String(process.pid)||!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID??'')||process.env.AWS_LAMBDA_FUNCTION_NAME||process.argv.length!==1||process.getuid()<=0||process.getuid()!==process.geteuid()||process.getgid()!==process.getegid())throw unavailable();
 const cap=install(33,context,session,material,providerConfig);loaded=true;assertOperationalSnsCertificateChannel(cap);return cap;
}
export function createOperationalSnsCertificateChannelFixture(fd,context,session,material,providerConfig){
 if(process.env.NODE_ENV!=='test'||process.env.AWS_LAMBDA_FUNCTION_NAME)throw unavailable();return install(fd,context,session,material,providerConfig);
}
export async function fetchOperationalSnsCertificate(channel,url,{redirect,signal}={}){
 const initial=assertOperationalSnsCertificateChannel(channel),state=channels.get(channel);
 if(!Number.isSafeInteger(state.sequence)||state.sequence>=Number.MAX_SAFE_INTEGER)throw unavailable();
 if(redirect!=='error'||!signal||typeof signal.aborted!=='boolean'||signal.aborted)throw unavailable();
 assertSnsCertificateUrl(initial.region,url);
 state.busy=true;const until=performance.now()+5000;
 const request={protocol:SNS_CERTIFICATE_PROTOCOL,sequence:++state.sequence,requestId:randomBytes(16).toString('hex'),url,session:state.identity};
 const bytes=encodeSnsCertificateFrame(request,2048),pending=Buffer.alloc(32769);let used=0;
 const guard=()=>{if(signal.aborted||performance.now()>=until)throw unavailable();return check(channel,false);};
 try{
  let offset=0;
  while(offset<bytes.length){guard();try{const count=writeSync(state.fd,bytes,offset,bytes.length-offset);if(count<=0)throw unavailable();offset+=count;}catch(error){if(!['EAGAIN','EWOULDBLOCK'].includes(error.code))throw error;}if(offset<bytes.length)await delay();}
  for(;;){
   guard();
   try{const count=readSync(state.fd,pending,used,pending.length-used,null);if(count<=0)throw unavailable();used+=count;if(used>32768)throw unavailable();
    const end=pending.indexOf(10,0);if(end>=0&&end<used){if(end!==used-1)throw unavailable();break;}
   }catch(error){if(!['EAGAIN','EWOULDBLOCK'].includes(error.code))throw error;}
   await delay();
  }
  guard();
  const response=exactSnsCertificateFields(decodeSnsCertificateFrame(pending.subarray(0,used),32768),[...Object.keys(request),'status','certificate']);
  if(Object.keys(request).filter(key=>key!=='session').some(key=>response[key]!==request[key])||
   !encodeSnsCertificateFrame(response.session,1024).equals(encodeSnsCertificateFrame(state.identity,1024))||response.status!=='ok'||typeof response.certificate!=='string'||response.certificate.length>26668||!/^[A-Za-z0-9+/]+={0,2}$/.test(response.certificate))throw unavailable();
  const certificate=Buffer.from(response.certificate,'base64');
  try{
   if(!certificate.length||certificate.length>20000||certificate.toString('base64')!==response.certificate)throw unavailable();
   check(channel,true);
   return new Response(certificate,{status:200,headers:{'Content-Length':String(certificate.length)}});
  }finally{certificate.fill(0);}
 }catch{closeOperationalSnsCertificateChannel(channel);throw unavailable();}
 finally{bytes.fill(0);pending.fill(0);state.busy=false;}
}
