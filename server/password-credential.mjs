// Shared legacy credential format: random hexadecimal salt + 64-byte scrypt.
// This module owns neither sessions nor DB access and never authorizes a commit.
import {randomBytes,scrypt,scryptSync,timingSafeEqual} from 'node:crypto';
function savedCredential(value){
 if(typeof value!=='string')return null;
 const parts=value.split(':');
 if(parts.length!==2||!parts[0]||! /^[a-fA-F0-9]{128}$/.test(parts[1]))return null;
 return {salt:parts[0],expected:Buffer.from(parts[1],'hex')};
}
export function hashPasswordCredential(password){
 const salt=randomBytes(16).toString('hex'),derived=scryptSync(password,salt,64);
 try{return `${salt}:${derived.toString('hex')}`;}finally{derived.fill(0);}
}
export function verifyPasswordCredentialSync(password,saved){
 if(typeof password!=='string')return false;
 const material=savedCredential(saved);if(!material)return false;
 let derived;
 try{derived=scryptSync(password,material.salt,64);return timingSafeEqual(derived,material.expected);}
 finally{derived?.fill(0);material.expected.fill(0);}
}
// Operational callers must authenticate the captured DB row again after this
// asynchronous boundary and before the session mutation. No SQLite transaction
// may remain open while waiting for the KDF. Returning true is not a capability.
export async function verifyPasswordCredential(password,saved){
 if(typeof password!=='string')return false;
 const material=savedCredential(saved);if(!material)return false;
 let derived;
 try{
  derived=await new Promise((resolve,reject)=>scrypt(password,material.salt,64,(error,key)=>error?reject(error):resolve(key)));
  return timingSafeEqual(derived,material.expected);
 }finally{derived?.fill(0);material.expected.fill(0);}
}
