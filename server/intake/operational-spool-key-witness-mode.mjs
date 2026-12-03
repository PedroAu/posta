// Separate deployment marker. It grants no authority or transport permission.
const modes=new WeakMap();
function active(env){
  return process.env.NODE_ENV==='production'&&env&&typeof env==='object'&&
    env.POSTA_SPOOL_WITNESS_MODE==='operational-spool-key-candidate-v1'&&
    ['AWS_LAMBDA_FUNCTION_NAME','AWS_LAMBDA_RUNTIME_API','LAMBDA_TASK_ROOT','POSTA_FIXTURE_MODE','POSTA_FIXTURE_RUNTIME']
      .every(field=>env[field]===undefined&&process.env[field]===undefined);
}
export function createOperationalSpoolKeyWitnessMode(env){
  if(!active(env))throw Error('spool witness mode unavailable');
  const mode=Object.freeze(Object.create(null));modes.set(mode,env);return mode;
}
export function isOperationalSpoolKeyWitnessMode(mode){return active(modes.get(mode));}
