import test from 'node:test';
import assert from 'node:assert/strict';
import {createControlProbeObservations} from './bench/control-probe-observation.mjs';
for(const [status,error] of [[503,null],[null,'request-failed'],[200,'request-failed']])test(`failure ${status}/${error} cannot label the next first success as a confirmed replay`,()=>{
 const tracker=createControlProbeObservations();
 assert.deepEqual(tracker.record('operation-a',status,error),{controlAttempt:1,retryAttempt:false,priorHttpSuccessObserved:false,httpSuccessObserved:false,retryAfterObservedSuccess:false});
 assert.deepEqual(tracker.record('operation-a',200,null),{controlAttempt:2,retryAttempt:true,priorHttpSuccessObserved:false,httpSuccessObserved:true,retryAfterObservedSuccess:false});
 assert.deepEqual(tracker.record('operation-a',200,null),{controlAttempt:3,retryAttempt:true,priorHttpSuccessObserved:true,httpSuccessObserved:true,retryAfterObservedSuccess:true});
});
test('history is per operation and failed retry preserves only the previously observed success',()=>{
 const tracker=createControlProbeObservations();tracker.record('operation-a',200,null);
 assert.deepEqual(tracker.record('operation-a',503,null),{controlAttempt:2,retryAttempt:true,priorHttpSuccessObserved:true,httpSuccessObserved:false,retryAfterObservedSuccess:true});
 assert.deepEqual(tracker.record('operation-b',200,null),{controlAttempt:1,retryAttempt:false,priorHttpSuccessObserved:false,httpSuccessObserved:true,retryAfterObservedSuccess:false});
 assert.deepEqual(tracker.record(undefined,200,null),{controlAttempt:null,retryAttempt:null,priorHttpSuccessObserved:null,httpSuccessObserved:null,retryAfterObservedSuccess:null});
});
