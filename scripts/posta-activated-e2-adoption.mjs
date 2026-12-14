import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {closeSync, fstatSync, readFileSync, readSync, writeSync} from 'node:fs';

const marks=new WeakMap();
const protocol='POSTA_SELECTED_SNAPSHOT_FD6_V1';
const profile=Object.freeze({schemaVersion:'0019',possibleKind:'campaign-revision',
  queryOnly:true,snapshotOnly:true,scopeAvailable:false,leaseObserved:true});
const unavailable=()=>new Error('Selected snapshot channel unavailable');
let attempted=false,closed=false;

function closeChannel(){
  if(closed)return;
  closed=true;
  try{closeSync(6);}catch{}
}

function checked(test){
  if(typeof test!=='function')throw unavailable();
  const result=test();
  if(result===false||result&&typeof result.then==='function')throw unavailable();
}

function normalized(value){
  if(value===null||typeof value==='string'||typeof value==='boolean')return value;
  if(typeof value==='number'&&Number.isFinite(value))return value;
  if(Array.isArray(value))return value.map(normalized);
  if(value&&typeof value==='object'&&
      (Object.getPrototypeOf(value)===Object.prototype||Object.getPrototypeOf(value)===null)){
    const result=Object.create(null);
    for(const key of Object.keys(value).sort())result[key]=normalized(value[key]);
    return result;
  }
  throw unavailable();
}

function canonical(value){
  return Buffer.from(JSON.stringify(normalized(value))+'\n','utf8');
}

function digest(secret,label,body){
  return createHmac('sha256',secret).update(label,'ascii').update(canonical(body)).digest('hex');
}

function nonblocking(fd){
  const info=readFileSync('/proc/self/fdinfo/'+fd,'ascii');
  const flags=/^flags:\s+([0-7]+)$/m.exec(info);
  if(!flags||!(Number.parseInt(flags[1],8)&0o4000))throw unavailable();
}

function idle(){
  if(closed||!fstatSync(6).isSocket())throw unavailable();
  nonblocking(6);
  try{
    if(readSync(6,Buffer.alloc(1),0,1,null)>=0)throw unavailable();
  }catch(error){if(!['EAGAIN','EWOULDBLOCK'].includes(error?.code))throw error;}
}

async function pause(test){
  checked(test);
  await new Promise(resolve=>setTimeout(resolve,5));
  checked(test);
}

async function sendFrame(frame,test,end){
  let offset=0;
  while(offset<frame.length&&performance.now()<end){
    checked(test);
    try{
      const count=writeSync(6,frame,offset,frame.length-offset,null);
      if(count<=0)throw unavailable();
      offset+=count;
    }catch(error){if(!['EAGAIN','EWOULDBLOCK'].includes(error?.code))throw error;}
    if(offset<frame.length)await pause(test);
  }
  if(offset!==frame.length)throw unavailable();
}

async function receiveFrame(test,end){
  const frame=Buffer.alloc(8193);
  let length=0;
  try{
    while(length<frame.length&&performance.now()<end){
      checked(test);
      try{
        const count=readSync(6,frame,length,frame.length-length,null);
        if(count<=0)throw unavailable();
        length+=count;
        const newline=frame.subarray(0,length).indexOf(10);
        if(newline!==-1){
          if(newline!==length-1||length>8192)throw unavailable();
          return Buffer.from(frame.subarray(0,length));
        }
      }catch(error){if(!['EAGAIN','EWOULDBLOCK'].includes(error?.code))throw error;}
      await pause(test);
    }
    throw unavailable();
  }finally{frame.fill(0);}
}

function secretFromHandoff(){
  const secret=Buffer.alloc(32),extra=Buffer.alloc(1);
  try{
    if(!fstatSync(23).isFIFO())throw unavailable();
    nonblocking(23);
    if(readSync(23,secret,0,32,null)!==32||readSync(23,extra,0,1,null)!==0)
      throw unavailable();
    return secret;
  }catch(error){secret.fill(0);throw error;}
  finally{try{closeSync(23);}catch{}extra.fill(0);}
}

export async function adoptSnapshot(data,check){
  if(attempted){closeChannel();throw unavailable();}
  attempted=true;
  let secret;
  try{
    secret=secretFromHandoff();
    checked(check);
    idle();
    const end=performance.now()+4000;
    const request={protocol,op:'hello',challenge:randomBytes(16).toString('hex'),
      sessionId:randomBytes(16).toString('hex'),scope:data.scope,selection:data.selection};
    const frame=canonical({...request,mac:digest(secret,'Q1\0',request)});
    if(frame.length>8192)throw unavailable();
    await sendFrame(frame,check,end);
    checked(check);
    const answer=await receiveFrame(check,end);
    checked(check);
    let parsed;
    try{parsed=JSON.parse(answer.toString('utf8'));}catch{throw unavailable();}
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||
       typeof parsed.mac!=='string'||!/^[a-f0-9]{64}$/.test(parsed.mac)||
       !canonical(parsed).equals(answer))throw unavailable();
    const {mac,...body}=parsed;
    const expected={...request,instance:data.instance,profile,winner:data.winner};
    if(!canonical(body).equals(canonical(expected))||
       !timingSafeEqual(Buffer.from(mac,'hex'),Buffer.from(digest(secret,'R1\0',body),'hex')))
      throw unavailable();
    idle();
    checked(check);
    if(performance.now()>=end)throw unavailable();
    const mark=Object.freeze(Object.create(null));
    const reader=data.selection.inspection?{
      sessionId:request.sessionId,head:data.selection.inspection.head,
      key:Buffer.from(digest(secret,'INSPECT\0',request),'hex'),
    }:null;
    marks.set(mark,{check,end,reader});
    return mark;
  }catch{
    closeChannel();
    throw unavailable();
  }finally{secret?.fill(0);}
}

export function consumeSnapshot(mark){
  const entry=marks.get(mark);
  marks.delete(mark);
  try{
    if(!entry||performance.now()>=entry.end)throw unavailable();
    checked(entry.check);
    idle();
    checked(entry.check);
    if(performance.now()>=entry.end)throw unavailable();
    return entry.reader?inspectionObserver(entry.reader):true;
  }catch{
    closeChannel();
    throw unavailable();
  }
}

function inspectionObserver({sessionId,key,head}){
  let sequence=0,busy=false;
  const close=()=>{key.fill(0);closeChannel();};
  return Object.freeze({close,async observe(digestHex,check){
    try{
      if(closed||busy||!/^[a-f0-9]{64}$/.test(digestHex))throw unavailable();
      busy=true;
      const end=performance.now()+4000;
      const query={protocol:'POSTA_SELECTED_INSPECTION_FD6_V1',op:'observeHead',
        challenge:randomBytes(16).toString('hex'),sessionId,sequence:++sequence,digest:digestHex};
      idle();
      checked(check);
      await sendFrame(canonical({...query,mac:digest(key,'QI\0',query)}),check,end);
      checked(check);
      const response=await receiveFrame(check,end);
      checked(check);
      const body={...query,head,scopeAvailable:false};
      const expected=canonical({...body,mac:digest(key,'RI\0',body)});
      if(response.length!==expected.length||!timingSafeEqual(response,expected)||performance.now()>=end)
        throw unavailable();
      idle();
      busy=false;
    }catch{
      close();
      throw unavailable();
    }
  }});
}
