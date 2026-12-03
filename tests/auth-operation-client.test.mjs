import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
const source=ts.transpileModule(readFileSync(new URL('../src/auth-operation.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
test('auth client retains UUID across uncertain and wrong-password retries without storing secrets',async()=>{
 const values=new Map(),previous=globalThis.sessionStorage;
 globalThis.sessionStorage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)};
 try{
  const {authOperation}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
  const one=authOperation('/auth/login',{email:'Owner@example.invalid',password:'secret'});
  const retry=authOperation('/auth/login',{email:'owner@example.invalid',password:'wrong'});assert.equal(one.id,retry.id);
  assert.equal(JSON.stringify([...values]).includes('secret'),false);assert.equal(JSON.stringify([...values]).includes('wrong'),false);
  retry.complete();assert.notEqual(authOperation('/auth/login',{email:'owner@example.invalid',password:'secret'}).id,one.id);
  const logout=authOperation('/auth/logout',{});assert.equal(logout.id,authOperation('/auth/logout',{}).id);logout.complete();assert.notEqual(logout.id,authOperation('/auth/logout',{}).id);
  assert.equal(authOperation('/auth/register',{}),null);
 }finally{if(previous===undefined)delete globalThis.sessionStorage;else globalThis.sessionStorage=previous;}
});
