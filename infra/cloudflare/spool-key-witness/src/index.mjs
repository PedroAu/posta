import {DurableObject} from 'cloudflare:workers';
import {createSpoolKeyWitnessDurableObject,createSpoolKeyWitnessRouter,unavailableSpoolWitness} from './runtime.mjs';
export class PostaSpoolKeyWitness extends DurableObject{
  constructor(ctx,env){super(ctx,env);try{this.runtime=createSpoolKeyWitnessDurableObject(ctx,env);}catch{this.runtime=null;}}
  fetch(request){return this.runtime?this.runtime.fetch(request):unavailableSpoolWitness();}
}
export default {fetch(request,env){return createSpoolKeyWitnessRouter(env).fetch(request);}};
