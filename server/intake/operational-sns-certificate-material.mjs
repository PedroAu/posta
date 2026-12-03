import {createHash} from 'node:crypto';
import {constants,openSync,closeSync,lstatSync,fstatSync,readSync} from 'node:fs';
import {captureSnsCertificateConfig,decodeSnsCertificateFrame} from './sns-certificate-contract.mjs';
const materialStates=new WeakMap();let loaded=false;
const fixed='/run/credentials/posta-intake-coordinator.service';
const unavailable=()=>new Error('SNS certificate material unavailable');
const fields=['dev','ino','size','mode','uid','gid','nlink','mtimeNs','ctimeNs'];
const same=(a,b)=>fields.every(name=>a[name]===b[name]);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
function openMaterial(directory,uid,gid){
 const dir=lstatSync(directory,{bigint:true});
 if(!dir.isDirectory()||dir.uid!==BigInt(uid)||![0n,BigInt(gid)].includes(dir.gid)||![0o500n,0o700n].includes(dir.mode&0o7777n))throw unavailable();
 const entries=[];let closed=false;
 const close=()=>{if(!closed){closed=true;for(const entry of entries){entry.bytes.fill(0);closeSync(entry.fd);}}};
 function readEntry(entry){
  const before=lstatSync(entry.path,{bigint:true}),opened=fstatSync(entry.fd,{bigint:true});
  if(!same(before,entry.pin)||!same(opened,entry.pin))throw unavailable();
  const bytes=Buffer.alloc(Number(entry.pin.size));let offset=0;
  try{while(offset<bytes.length){const count=readSync(entry.fd,bytes,offset,bytes.length-offset,offset);if(count<=0)throw unavailable();offset+=count;}
   if(!same(lstatSync(entry.path,{bigint:true}),entry.pin)||!same(fstatSync(entry.fd,{bigint:true}),entry.pin))throw unavailable();return bytes;
  }catch(error){bytes.fill(0);throw error;}
 }
 try{
  for(const [name,maximum]of [['posta-sns-certificate-config',8192],['posta-sns-certificate-config-sha256',65]]){
   const path=`${directory}/${name}`,pin=lstatSync(path,{bigint:true});
   if(!pin.isFile()||pin.nlink!==1n||pin.uid!==BigInt(uid)||![0n,BigInt(gid)].includes(pin.gid)||(pin.mode&0o7777n)!==0o400n||pin.size<1n||pin.size>BigInt(maximum))throw unavailable();
   const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_CLOEXEC),entry={path,pin,fd,bytes:Buffer.alloc(0)};entries.push(entry);entry.bytes=readEntry(entry);entry.digest=digest(entry.bytes);
  }
  if(entries[1].bytes.toString('ascii')!==entries[0].digest+'\n')throw unavailable();
  const config=captureSnsCertificateConfig(decodeSnsCertificateFrame(entries[0].bytes,8192));
  const capability=Object.freeze(Object.create(null));
  const check=()=>{
   try{if(closed||!same(lstatSync(directory,{bigint:true}),dir))throw unavailable();
    for(const entry of entries){const bytes=readEntry(entry);try{if(digest(bytes)!==entry.digest)throw unavailable();}finally{bytes.fill(0);}}return config;
   }catch{close();throw unavailable();}
  };
  materialStates.set(capability,{check,close});check();return capability;
 }catch{close();throw unavailable();}
}
export function loadOperationalSnsCertificateMaterial(){
 if(loaded||process.platform!=='linux'||process.env.NODE_ENV!=='production'||process.env.POSTA_INTAKE_ROLE!=='coordinator'||process.env.CREDENTIALS_DIRECTORY!==fixed||process.env.SYSTEMD_EXEC_PID!==String(process.pid)||!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID??'')||process.env.AWS_LAMBDA_FUNCTION_NAME||process.argv.length!==1||process.getuid()<=0||process.getuid()!==process.geteuid()||process.getgid()!==process.getegid())throw unavailable();
 const capability=openMaterial(fixed,process.geteuid(),process.getegid());loaded=true;return capability;
}
export function assertOperationalSnsCertificateMaterial(material){const state=materialStates.get(material);if(!state)throw unavailable();return state.check();}
export function closeOperationalSnsCertificateMaterial(material){const state=materialStates.get(material);if(!state)throw unavailable();state.close();}
export function createOperationalSnsCertificateMaterialFixture({directory,uid,gid}){
 if(process.env.NODE_ENV!=='test'||process.env.AWS_LAMBDA_FUNCTION_NAME)throw unavailable();return openMaterial(directory,uid,gid);
}
