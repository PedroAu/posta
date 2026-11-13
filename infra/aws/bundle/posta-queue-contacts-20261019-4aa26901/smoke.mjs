import assert from 'node:assert/strict';
import { createApp } from '/app/server/app.mjs';
const instance=createApp({dbPath:':memory:',env:{NODE_ENV:'test',DEMO_ENABLED:'false',REGISTRATION_ENABLED:'true',EMAIL_PROVIDER:'smtp',SEND_ENABLED:'false',TEST_SEND_ENABLED:'false',APP_URL:'http://127.0.0.1:4311'}});
const server=instance.app.listen(0,'127.0.0.1');
await new Promise(resolve=>server.once('listening',resolve));
let cookie='';const base=`http://127.0.0.1:${server.address().port}`;
async function call(path,method='GET',body){const response=await fetch(base+path,{method,headers:{...(cookie?{Cookie:cookie}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});const data=await response.json();if(!response.ok)throw new Error(`Smoke ${path} ${response.status}`);cookie=response.headers.get('set-cookie')?.split(';')[0]||cookie;return data;}
try{
 await call('/api/auth/register','POST',{name:'Smoke sintético',company:'Empresa sintética',email:'synthetic@example.invalid',password:'senha-sintetica-longa-123'});
 const state=await call('/api/state');await call('/api/settings','PUT',{...state.settings,address:'Rua de teste, 100'});
 const contact=await call('/api/contacts','POST',{name:'Contato sintético',email:'contact@example.invalid',tag:'Cursos',consent:true});
 const edited=await call(`/api/contacts/${contact.id}`,'PATCH',{name:'Nome revisado',tag:'Revisada',expected:{name:contact.name,tag:contact.tag}});assert.equal(edited.consent,true);
 assert.equal((await call('/api/contacts/tags','PATCH',{tag:'Lote',contacts:[{id:contact.id,expectedTag:'Revisada'}]})).updated,1);
 const campaign=await call('/api/campaigns','POST',{name:'Smoke fila',subject:'Simulação',senderName:'Empresa',senderEmail:'synthetic@example.invalid',replyTo:'synthetic@example.invalid',segment:'Lote',blocks:[{id:'heading',type:'heading',content:'Teste sintético'}]});
 await call(`/api/campaigns/${campaign.id}/simulate`,'POST',{});
 await call(`/api/campaigns/${campaign.id}/pause`,'POST',{});await instance.tick();
 assert.equal(instance.store.db.prepare('SELECT status FROM jobs').get().status,'queued');
 await call(`/api/campaigns/${campaign.id}/resume`,'POST',{confirmName:campaign.name});
 await call(`/api/campaigns/${campaign.id}/cancel`,'POST',{confirmName:campaign.name});await instance.tick();
 assert.equal(instance.store.db.prepare('SELECT status FROM jobs').get().status,'cancelled');
 assert.equal(instance.store.get(state.user.tenant,'campaigns',campaign.id).status,'cancelled');
 console.log(JSON.stringify({isolatedContainerSmoke:true,node:process.version,queueControls:true,contactEdit:true,bulkTags:true,externalEmailSends:0}));
} finally{await new Promise(resolve=>server.close(resolve));instance.store.db.close();}
