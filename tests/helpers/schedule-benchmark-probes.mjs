// Isolated synthetic campaigns. Their no-op controls record real durable
// results but neither queue recipients nor edit the campaign being scheduled.
export const SCHEDULE_CONTROL_PROBES=Object.freeze([
 Object.freeze({campaign:'probe-paused',name:'Synthetic paused probe',action:'pause',status:'paused',operationId:'11111111-1111-4111-8111-111111111112'}),
 Object.freeze({campaign:'probe-queued',name:'Synthetic queued probe',action:'resume',status:'queued',operationId:'11111111-1111-4111-8111-111111111113'}),
 Object.freeze({campaign:'probe-cancelled',name:'Synthetic cancelled probe',action:'cancel',status:'cancelled',operationId:'11111111-1111-4111-8111-111111111114'}),
]);
export function seedScheduleControlProbes(db){
 if(db.isTransaction!==true)throw new Error('Contained synthetic seed transaction required.');
 for(const probe of SCHEDULE_CONTROL_PROBES)db.prepare('INSERT INTO entities VALUES(?,?,?,?,?)').run(probe.campaign,'tenant','campaigns',JSON.stringify({name:probe.name,status:probe.status,sendMode:'local'}),'2026-12-03T00:00:00.000Z');
}
