// The child cannot select a database, open a write scope or request a grant.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {fstatSync,readFileSync,readSync,writeSync} from 'node:fs';

const {launcher,scope,binding,instance}=JSON.parse(process.env.POSTA_NATIVE_RECEIPT_TEST);
const verify=()=>{
  assert.equal(process.pid,launcher.pid);
  const stat=readFileSync('/proc/self/stat','ascii');
  assert.equal(stat.slice(stat.lastIndexOf(')')+2).split(' ')[19],launcher.startTime);
  const main=fstatSync(4,{bigint:true}),lease=fstatSync(24,{bigint:true});
  assert.equal(main.dev.toString(),binding.mainDev);
  assert.equal(main.ino.toString(),binding.mainIno);
  assert.equal(main.mode,0o100600n);
  assert.equal(lease.mode,0o100600n);
  assert.equal(lease.size,0n);
  for(const fd of [4,24]){
    const info=readFileSync('/proc/self/fdinfo/'+fd,'ascii');
    const flags=/^flags:\s+([0-7]+)$/m.exec(info);
    assert.ok(flags);
    assert.equal(parseInt(flags[1],8)&0o10000003,0);
    if(fd===24)assert.ok(info.split('\n').some(line=>/^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+/.test(line)
      &&line.endsWith(':'+lease.ino+' 0 EOF')));
  }
  assert.ok(fstatSync(6).isSocket());
};
verify();
const request={protocol:'POSTA_MAIN_RECEIPT_FIXTURE_SUPERVISOR_FD6_V2',op:'hello',
  challenge:randomBytes(16).toString('hex'),sessionId:randomBytes(16).toString('hex'),scope};
const wire=value=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'?
  Object.fromEntries(Object.entries(item).sort(([a],[b])=>a<b?-1:a>b?1:0)):item)+'\n';
const outgoing=Buffer.from(wire(request));
assert.equal(writeSync(6,outgoing),outgoing.length);
const incoming=Buffer.alloc(8192);
let end=0;
while(end<incoming.length&&incoming[end-1]!==10){
  const count=readSync(6,incoming,end,incoming.length-end,null);
  assert.ok(count>0);
  end+=count;
}
const profile={schemaVersion:'0019',possibleKind:'campaign-revision',queryOnly:true,
  snapshotOnly:true,scopeAvailable:false,leaseObserved:true};
assert.ok(incoming.subarray(0,end).equals(Buffer.from(wire({...request,instance,profile,winner:binding}))));
verify();
process.stdout.write(JSON.stringify({pid:process.pid,outcome:'live',hello:true,scopeAvailable:false,
  readOnlyMain:true,leaseHeld:true,grant:false})+'\n');
