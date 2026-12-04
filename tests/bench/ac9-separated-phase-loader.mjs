// Diagnostic-only ESM loader; injects aggregate timing in disposable processes.
// Production files on disk stay unchanged; injected timing can affect runtime.
export async function load(url, context, nextLoad) {
 const result=await nextLoad(url,context);
 if(!url.endsWith('/server/intake/operational-domain-coordinator.mjs')&&!url.endsWith('/server/intake/main-checkpoint-v2-gateway.mjs'))return result;
 let source=Buffer.from(result.source).toString('utf8');
 const replace=(oldValue,newValue)=>{if(!source.includes(oldValue))throw Error('profile source drift');source=source.replace(oldValue,newValue);};
 if(url.endsWith('/operational-domain-coordinator.mjs')){
  replace('  let turn=Promise.resolve(),stopping=false;',`  let turn=Promise.resolve(),stopping=false;
  globalThis.__ac9Phase={current:null,stats:Object.create(null)};
  const measured=async(label,action)=>{const phase=globalThis.__ac9Phase,prior=phase.current,start=performance.now();phase.current=label;try{return await action();}finally{const item=phase.stats[label]??={calls:0,elapsedMs:0,rebuildCalls:0,rebuildMs:0};item.calls++;item.elapsedMs+=performance.now()-start;phase.current=prior;}};`);
  replace('  const serialize=action=>{\n    const result=turn.then(action);','  const serialize=(action,label)=>{\n    const result=turn.then(()=>measured(label,action));');
  replace('(context,supervisor,request,diagnostics)));','(context,supervisor,request,diagnostics),request.operation));');
  replace("const cleanup=await executeOperationalQueueCleanupTick(context,supervisor);if(cleanup.state==='idle'&&diagnostics)await executeOperationalScheduleTick(context,supervisor,diagnostics.channel,diagnostics.config);", "const cleanup=await measured('automatic.cleanup',()=>executeOperationalQueueCleanupTick(context,supervisor));if(cleanup.state==='idle'&&diagnostics)await measured('automatic.schedule',()=>executeOperationalScheduleTick(context,supervisor,diagnostics.channel,diagnostics.config));");
  replace('      });\n    }\n  })();',"      },'automatic');\n    }\n  })();");
 }else{
  const old=`export function verifyMainCheckpointV2GatewayReadSet(capability) {
  const state = stateFor(capability), current = computeMainCheckpointV2Gateway(capability);
  const rebuilt = rebuildInstalledMainCheckpointV2(state.options);
  try {
    if (rebuilt.root !== current.commitment) fail();
    stateFor(capability); return current;
  } finally { closeMainCheckpointV2(rebuilt); }
}`;
  const wrapper=old.replace('  const state = stateFor(capability)', '  const _start=performance.now(); try {\n  const state = stateFor(capability)').replace('  } finally { closeMainCheckpointV2(rebuilt); }\n}',`  } finally { closeMainCheckpointV2(rebuilt); }
  } finally { const p=globalThis.__ac9Phase; if(p?.current){const x=p.stats[p.current]??={calls:0,elapsedMs:0,rebuildCalls:0,rebuildMs:0};x.rebuildCalls++;x.rebuildMs+=performance.now()-_start;} }
}`);
  replace(old,wrapper);
 }
 return {...result,source,shortCircuit:true};
}
