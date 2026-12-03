// Local ceremony candidate: independent authorization consumption and current-floor checks are not implemented.
import {DurableObject} from 'cloudflare:workers';
import {createSpoolKeyWitnessBootstrapDurableObject,createSpoolKeyWitnessBootstrapRouter,unavailableSpoolWitness} from './runtime.mjs';
export class PostaSpoolKeyWitness extends DurableObject{
  constructor(ctx,env){super(ctx,env);try{this.runtime=createSpoolKeyWitnessBootstrapDurableObject(ctx,env);}catch{this.runtime=null;}}
  fetch(request){return this.runtime?this.runtime.fetch(request):unavailableSpoolWitness();}
}
export default {fetch(request,env){return createSpoolKeyWitnessBootstrapRouter(env).fetch(request);}};
