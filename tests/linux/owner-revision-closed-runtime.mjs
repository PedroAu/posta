// Evaluated only under the offline, pinned systemd coordinator.
import {assertClosedOwnerRevisionSelection, negotiateClosedOwnerRevision} from 'file:///posta/server/intake/operational-owner-revision-scope.mjs';
import {closeSync, writeSync} from 'node:fs';
import assert from 'node:assert/strict';

export async function negotiate(pins) {
  let session;
  try {
    session = await negotiateClosedOwnerRevision(pins);
  } catch {
    writeSync(1,'revision-refused\n');
    process.exit(1);
  }
  const report = session.report;
  assert.match(report.selectionSha256,/^[a-f0-9]{64}$/);
  assert.deepEqual(report,{mode:'closed',grant:false,send:false,ack:false,deletePermitted:false,
    selectionSha256:report.selectionSha256});
  assertClosedOwnerRevisionSelection(session,pins.selection);
  let disconnected = false;
  writeSync(1,'closed-runtime\n');
  process.once('SIGUSR2',()=>{
    disconnected = true;
    closeSync(6);
    assert.throws(session.check);
    assert.throws(session.check);
    writeSync(1,'scope-disconnected\n');
  });
  setInterval(()=>{
    if (disconnected) return;
    try { session.check(); } catch { process.exit(1); }
  },25);
}
