// Diagnostic only: instrument a disposable captured source tree, never the
// working checkout. No authority, transaction, SQL or gate is replaced.
import {readFileSync,writeFileSync,realpathSync,existsSync} from 'node:fs';
import {resolve,dirname,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import ts from 'typescript';
const checkout=realpathSync(fileURLToPath(new URL('../..',import.meta.url)));
const root=realpathSync(process.argv[2]??checkout);
if(root===checkout||!existsSync(resolve(root,'source-hashes.json'))||existsSync(resolve(root,'profile-instrumentation.json')))throw new Error('Fresh disposable captured tree required.');
const helper='tests/bench/runtime-profile.mjs';
const modules={
 'server/intake/operational-main-coordinator-context-engine.mjs':['executeOperationalScheduleTick'],
 'server/intake/freshness-journal-verifier.mjs':['inspectFreshnessJournal','inspectMainCheckpointV2IndexedHead'],
 'server/intake/schedule-materialization-v2.mjs':['prepareScheduleMaterializationV2','applyScheduleMaterializationV2','readScheduleMaterializationBatchV2'],
 'server/intake/main-checkpoint-v2-gateway.mjs':['snapshot','withMainReadBatch','captureMainCheckpointV2ReadRoots','verifyMainCheckpointV2GatewayReadSet','proveMainCompactWriteReadSet','beginMutation','finishMutation','pageMainCheckpointV2ReadSet','pageScheduleIndex'],
 'server/intake/main-checkpoint-v2.mjs':['rebuildInstalledMainCheckpointV2','auditInstalledMainCheckpointV2'],
 'server/intake/persistent-row-multiset-v2.mjs':['applyPersistentRowNetChangesV2','verifyPersistentRowMultisetRowsV2','auditPersistentRowMultisetV2'],
 'server/intake/ordered-index-v2.mjs':['applyOrderedIndexChangesV2','auditOrderedIndexV2','pageOrderedIndexV2','verifyOrderedIndexPageV2'],
 'server/campaign-schedule-staging.mjs':['stageValidatedScheduleBatch','publishValidatedScheduleStage'],
 'server/intake/stage-batch-write-v2.mjs':['applyProvedStageBatchV2'],
};
writeFileSync(resolve(root,helper),`import {performance} from 'node:perf_hooks';
let active=null;const stack=[];
export function profileSync(label,fn){
 if(!active)return fn();const context=active,frame={children:0},start=performance.now();stack.push(frame);
 try{return fn();}finally{const elapsed=performance.now()-start;stack.pop();if(stack.length)stack.at(-1).children+=elapsed;
 const item=context.stats[label]??={calls:0,totalMs:0,selfMs:0,maxMs:0};item.calls++;item.totalMs+=elapsed;item.selfMs+=Math.max(0,elapsed-frame.children);item.maxMs=Math.max(item.maxMs,elapsed);}
}
export async function profileTick(fn){
 if(active)throw new Error('Overlapping diagnostic tick.');const context={stats:{}},start=performance.now();active=context;
 try{const result=await fn();process.send?.({event:'profile',profile:{step:result.value?.step??result.state,elapsedMs:performance.now()-start,stats:context.stats}});return result;}
 finally{active=null;}
}
`);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex'),manifest={protocol:'POSTA_SCHEDULE_PHASE_PROFILE_V1',modules:{},inclusiveTimings:true,synchronousSelfTimes:true};
for(const [path,names]of Object.entries(modules)){
 const target=resolve(root,path),source=readFileSync(target,'utf8'),ast=ts.createSourceFile(path,source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
 if(ast.parseDiagnostics.length)throw new Error('Invalid captured module.');
 const replacements=[],wrappers=[];
 for(const name of names){
  const declarations=ast.statements.filter(node=>ts.isFunctionDeclaration(node)&&node.name?.text===name);
  if(declarations.length!==1||declarations[0].asteriskToken)throw new Error('Profile function not found: '+name);
  const declaration=declarations[0],exported=declaration.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword),async=declaration.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword),original='__profile_original_'+name;
  if(async&&name!=='executeOperationalScheduleTick')throw new Error('Unexpected async profile.');
  replacements.push({start:declaration.name.getStart(ast),end:declaration.name.getEnd(),value:original});
  const invocation=name==='executeOperationalScheduleTick'?`profileTick(()=>${original}(...args))`:`profileSync(${JSON.stringify(path+':'+name)},()=>${original}(...args))`;
  wrappers.push(`${exported?'export ':''}function ${name}(...args){return ${invocation};}`);
 }
 let modified=source;for(const item of replacements.sort((a,b)=>b.start-a.start))modified=modified.slice(0,item.start)+item.value+modified.slice(item.end);
 let importPath=relative(dirname(target),resolve(root,helper)).split('\\').join('/');if(!importPath.startsWith('.'))importPath='./'+importPath;
 modified=`import {profileSync,profileTick} from ${JSON.stringify(importPath)};\n`+modified+'\n'+wrappers.join('\n')+'\n';
 writeFileSync(target,modified);manifest.modules[path]={beforeSha256:sha(source),afterSha256:sha(modified),functions:names};
}
const driverPath=resolve(root,'tests/bench/schedule-compact-http-workload.mjs'),driver=readFileSync(driverPath,'utf8');
const changes=[['const samples=[],heads=[];','const samples=[],heads=[],profiles=[];'],["if(value.event==='head')heads.push(value.head);","if(value.event==='head')heads.push(value.head);if(value.event==='profile')profiles.push(value.profile);"],['exit,heads,metrics,probes:summary','exit,heads,metrics,profiles,probes:summary']];
let changed=driver;for(const [before,after]of changes){if(changed.split(before).length!==2)throw new Error('Profile driver changed.');changed=changed.replace(before,after);}
writeFileSync(driverPath,changed);manifest.modules['tests/bench/schedule-compact-http-workload.mjs']={beforeSha256:sha(driver),afterSha256:sha(changed)};
manifest.modules[helper]={afterSha256:sha(readFileSync(resolve(root,helper)))};
writeFileSync(resolve(root,'profile-instrumentation.json'),JSON.stringify(manifest,null,2)+'\n');
