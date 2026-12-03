import {capturePlainData} from '../plain-data.mjs';
import {parseStrictJson} from './strict-json.mjs';
export const SNS_CERTIFICATE_PROTOCOL='POSTA_SNS_CERTIFICATE_FETCH_V1';
const unavailable=()=>new Error('SNS certificate channel unavailable');
export function exactSnsCertificateFields(value,fields){
 const result=capturePlainData(value,fields);if(Object.keys(result).length!==fields.length)throw unavailable();return result;
}
const canonical=value=>value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
export function encodeSnsCertificateFrame(value,maxBytes){
 const bytes=Buffer.from(JSON.stringify(canonical(value))+'\n');
 if(bytes.length>maxBytes||bytes.some(byte=>byte>127))throw unavailable();return bytes;
}
export function decodeSnsCertificateFrame(bytes,maxBytes){
 const value=parseStrictJson(bytes,{maxBytes,maxDepth:4});
 if(!encodeSnsCertificateFrame(value,maxBytes).equals(bytes))throw unavailable();return value;
}
export function captureSnsCertificateConfig(input){
 const value=exactSnsCertificateFields(input,['protocol','installationId','tenantId','storeId','generationId','epochId','policyVersion','region','mainAnchorSha256']);
 if(value.protocol!=='POSTA_SNS_CERTIFICATE_CONFIG_V1'||value.storeId!=='main'||
 ['installationId','tenantId','generationId','epochId','policyVersion'].some(key=>typeof value[key]!=='string'||!/^[A-Za-z0-9._-]{1,128}$/.test(value[key]))||
 typeof value.region!=='string'||!/^[a-z]{2}(?:-[a-z]+)+-[1-9]$/.test(value.region)||typeof value.mainAnchorSha256!=='string'||!/^[a-f0-9]{64}$/.test(value.mainAnchorSha256))throw unavailable();
 return Object.freeze(value);
}
export function assertSnsCertificateUrl(region,url){
 if(typeof url!=='string'||url.length>1024||!url.startsWith(`https://sns.${region}.amazonaws.com`))throw unavailable();
 const path=url.slice(`https://sns.${region}.amazonaws.com`.length);
 if(!/^\/SimpleNotificationService-[A-Za-z0-9_-]+\.pem$/.test(path))throw unavailable();return url;
}
