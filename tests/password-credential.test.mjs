import assert from 'node:assert/strict';
import test from 'node:test';
import {scryptSync} from 'node:crypto';
import {hashPasswordCredential,verifyPasswordCredentialSync,verifyPasswordCredential} from '../server/password-credential.mjs';
test('shared credential implementation preserves historical scrypt hashes and generated format',async()=>{
 const password='Senha sintética 😀',salt='00112233445566778899aabbccddeeff';
 const historical=`${salt}:${scryptSync(password,salt,64).toString('hex')}`;
 assert.equal(verifyPasswordCredentialSync(password,historical),true);assert.equal(await verifyPasswordCredential(password,historical),true);
 const generated=hashPasswordCredential(password);assert.match(generated,/^[a-f0-9]{32}:[a-f0-9]{128}$/);
 assert.equal(verifyPasswordCredentialSync(password,generated),true);assert.equal(await verifyPasswordCredential('outra senha',generated),false);
 // Historical salt text and uppercase hexadecimal remain accepted.
 const legacy=`old-salt:${scryptSync(password,'old-salt',64).toString('hex').toUpperCase()}`;
 assert.equal(await verifyPasswordCredential(password,legacy),true);
});
test('malformed stored hashes fail closed without length exceptions or coercion',async()=>{
 for(const saved of [null,undefined,{},'invalid','salt:00','salt:'+ 'g'.repeat(128),':'+ 'a'.repeat(128),'salt:'+ 'a'.repeat(128)+':extra']){
  assert.equal(verifyPasswordCredentialSync('password',saved),false);assert.equal(await verifyPasswordCredential('password',saved),false);
 }
 assert.equal(await verifyPasswordCredential({},'salt:'+ 'a'.repeat(128)),false);
});
test('asynchronous verification yields the event loop and issues no domain or session capability',async()=>{
 const saved=hashPasswordCredential('secret');let yielded=false,completed=false;
 const verify=verifyPasswordCredential('secret',saved).then(value=>{completed=true;return value;});
 await Promise.resolve();assert.equal(completed,false);
 await new Promise(resolve=>setImmediate(()=>{yielded=true;resolve();}));
 assert.equal(yielded,true);assert.equal(await verify,true);
});
