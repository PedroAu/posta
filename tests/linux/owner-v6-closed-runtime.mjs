// Evaluated only by the offline systemd topology probe. The program can
// inspect FD34, but only exchanges a mode frame on FD6. No domain client.
import {closeSync, fstatSync, readSync, writeSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';

export async function negotiate(expectedIdentity,requestProtocol) {
  const request = {op:'mode',phase:'runtime',protocol:requestProtocol,requestId:randomBytes(16).toString('hex')};
  const frame = Buffer.from(JSON.stringify(request)+'\n');
  assert.equal(writeSync(6,frame),frame.length);
  const buffer = Buffer.alloc(4097);
  const deadline = performance.now()+15000;
  const read = () => {
    try { return readSync(6,buffer,0,buffer.length,null); }
    catch (error) {
      if (error.code !== 'EAGAIN') throw error;
      return -1;
    }
  };
  let size;
  while ((size=read()) < 0 && performance.now()<deadline) await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(size>0 && size<=4096 && buffer[size-1]===10);
  const reply = JSON.parse(buffer.toString('utf8',0,size));
  if (reply.protocol !== 'POSTA_SUPERVISOR_OPERATION_SCOPE_V6') {
    writeSync(1,'rejected-version\n');
    process.exit(1);
  }
  const before = fstatSync(34);
  assert.deepEqual(reply,{...request,protocol:'POSTA_SUPERVISOR_OPERATION_SCOPE_V6',
    profile:'owner-test-v1',identity:expectedIdentity,mode:'closed',pairVerified:true,
    ack:false,deletePermitted:false,grant:false,send:false});
  assert.equal(fstatSync(6).ino,expectedIdentity.scopeInode);
  assert.ok(before.isSocket() && before.ino===expectedIdentity.coordinatorInode);
  assert.equal(fstatSync(34).ino,before.ino);
  // On fault injection stay alive until the supervisor actually detects
  // the lost channel. A process exit alone would mask that failure.
  let disconnected = false;
  process.once('SIGUSR2',()=>{
    disconnected = true;
    closeSync(6);
    writeSync(1,'scope-disconnected\n');
  });
  setInterval(()=>{
    if ((!disconnected && read()!==-1) || fstatSync(34).ino!==before.ino) process.exit(1);
  },25);
  writeSync(1,'closed-runtime');
}
