// Only the simulator's named-DO bookkeeping row is filtered. All production
// runtime, signatures, Access checks, commands and storage transitions run.
import {DurableObject} from 'cloudflare:workers';
import {createSpoolKeyWitnessBootstrapDurableObject,createSpoolKeyWitnessBootstrapRouter,unavailableSpoolWitness} from '../../infra/cloudflare/spool-key-witness/src/runtime.mjs';
export function storageFor(ctx){return {
  transactionSync:callback=>ctx.storage.transactionSync(callback),
  sync:()=>ctx.storage.sync(),
  sql:{exec(query,...bindings){
    const cursor=ctx.storage.sql.exec(query,...bindings);
    if(query==="SELECT name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name"){
      const rows=cursor.toArray().filter(row=>!(row.name==='__miniflare_do_name'&&row.tbl_name==='__miniflare_do_name'));
      return {toArray:()=>rows,rowsWritten:cursor.rowsWritten};
    }
    return cursor;
  }},
};}
export class FixtureSpoolKeyWitness extends DurableObject{
  constructor(ctx,env){super(ctx,env);try{this.runtime=createSpoolKeyWitnessBootstrapDurableObject({id:ctx.id,storage:storageFor(ctx)},env);}catch{this.runtime=null;}}
  fetch(request){return this.runtime?this.runtime.fetch(request):unavailableSpoolWitness();}
}
export default {fetch(request,env){const url=new URL(request.url),origin=JSON.parse(env.POSTA_SPOOL_WITNESS_CONFIGURATION_JSON).origin;const canonical=new Request(new URL(url.pathname+url.search,origin),request);return createSpoolKeyWitnessBootstrapRouter(env).fetch(canonical);}};
