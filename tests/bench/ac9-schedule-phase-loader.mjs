// Disposable fixture loader. Exact source matches fail closed on code drift;
// production modules on disk and the FD7 protocol remain unchanged.
import {createHash} from 'node:crypto';
const pinnedSources=Object.freeze({
  'operational-main-coordinator-context-engine.mjs':'6f5e3fdb25240f34fcf0344abad9c859051e4d11671dc9dc79f3e6ae58ea753a',
  'schedule-materialization-v2.mjs':'d999864166318e84ec3303d3db2b7242de6070c73a026cb39874c6d1b66ca4e0',
});
export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  const engine = url.endsWith('/server/intake/operational-main-coordinator-context-engine.mjs');
  const materialization = url.endsWith('/server/intake/schedule-materialization-v2.mjs');
  if (!engine && !materialization) return result;
  let source = Buffer.from(result.source).toString('utf8');
  const basename=url.slice(url.lastIndexOf('/')+1);
  if(createHash('sha256').update(source).digest('hex')!==pinnedSources[basename])throw Error('schedule diagnostic source hash drift');
  if (materialization) {
    const startMarker = 'export function readScheduleMaterializationBatchV2(db,input,proof){';
    const endMarker = '\nfunction actionIdentity(value){';
    if (source.split(startMarker).length !== 2 || source.split(endMarker).length !== 2) throw Error('schedule materialization diagnostic source drift');
    const start = source.indexOf(startMarker), end = source.indexOf(endMarker,start);
    let section = source.slice(start,end);
    const returnMarker = ' return {read,intent,stage,cert,checked,roots,action,members,identity,compactValidation,counts,campaignCounts,quota,memberEpochs,stageScope,publishReady,publishScope,publishState,publishControlProfile,publishControl,initialReady,purposeMapping,identityParent,revisionIdentityProfile};';
    if (section.split(returnMarker).length !== 2) throw Error('schedule materialization diagnostic source drift');
    section = section.replace(startMarker,startMarker+'\n const materializationReadStart=performance.now();');
    section = section.replace(returnMarker,' globalThis.__ac9ScheduleTrace?.record("readset-materialization",materializationReadStart,{step:action,observedHead:null,headSource:"transaction-read"});\n'+returnMarker);
    source = source.slice(0,start)+section+source.slice(end);
    return {...result,source,shortCircuit:true};
  }
  const marker = 'export async function executeOperationalScheduleTick(context,session,channel,inputConfig) {';
  const start = source.indexOf(marker);
  const end = source.length;
  if (start < 0) throw Error('schedule diagnostic source drift');
  let section = source.slice(start, end);
  const replace = (oldValue, newValue) => {
    if (section.split(oldValue).length !== 2) throw Error('schedule diagnostic source drift');
    section = section.replace(oldValue, newValue);
  };
  replace('    try {head=await selectionHead();}',
    '    try {const phaseStart=performance.now();head=await selectionHead();globalThis.__ac9ScheduleTrace?.record("selection-read",phaseStart,{observedHead:head.position,headSource:"transaction-read"});}');
  replace('    const remote=await state.client.observeHead({expectedVersion:head.version,previousPosition:head.position,previousCommitment:head.commitment});',
    '    const observeStart=performance.now();const remote=await state.client.observeHead({expectedVersion:head.version,previousPosition:head.position,previousCommitment:head.commitment});globalThis.__ac9ScheduleTrace?.record("observeHead",observeStart,{observedHead:head.position,headSource:"pre-observation-read",remoteState:remote.remoteState});');
  replace('        receipt=captureMainCheckpointV2ReadRoots(state.mainCheckpointV2,{expectedGlobalRoot:current.snapshot});',
    '        const rootsStart=performance.now();receipt=captureMainCheckpointV2ReadRoots(state.mainCheckpointV2,{expectedGlobalRoot:current.snapshot});globalThis.__ac9ScheduleTrace?.record("readset-roots",rootsStart,{observedHead:current.position,headSource:"transaction-read"});');
  replace('        const selectionRoots=describeMainCheckpointV2ReadRoots(state.mainCheckpointV2,receipt);',
    '        const catalogStart=performance.now();const selectionRoots=describeMainCheckpointV2ReadRoots(state.mainCheckpointV2,receipt);globalThis.__ac9ScheduleTrace?.record("readset-catalog",catalogStart,{observedHead:current.position,headSource:"transaction-read",indexCount:selectionRoots.indexes.length});');
  replace('          try {incremental=prepareScheduleMaterializationV2(state.db,args,{gateway:state.mainCheckpointV2,receipt,assertFence:state.check});}',
    '          try {const prepareStart=performance.now();incremental=prepareScheduleMaterializationV2(state.db,args,{gateway:state.mainCheckpointV2,receipt,assertFence:state.check});globalThis.__ac9ScheduleTrace?.record("step-prepare",prepareStart,{step:incremental.step,operationDigest:createHash("sha256").update(incremental.authorityId).digest("hex"),observedHead:current.position,headSource:"transaction-read"});}');
  replace('    const committed=await executeMainOperation(context,session,kind,{},decision);',
    '    const executeStart=performance.now();const committed=await executeMainOperation(context,session,kind,{},decision);globalThis.__ac9ScheduleTrace?.record("step-execute-inclusive",executeStart,{step:incremental?.step??kind,kind,operationDigest:createHash("sha256").update(authorityId).digest("hex"),observedHead:context.status().headPosition,headSource:"post-execute-observation"});');
  source = source.slice(0, start) + section + source.slice(end);
  return {...result, source, shortCircuit: true};
}
