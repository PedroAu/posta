import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {assertClosedOwnerRevisionSelection, verifyOwnerRevisionTranscript as verify} from '../server/intake/operational-owner-revision-scope.mjs';

// Use the synthetic boundary values from the Python tests and the actual
// supervisor serializer. Neither endpoint opens a socket or selects a service.
const output = execFileSync('python3', ['-I', '-B', '-c', `
import sys
sys.path[:0] = ['.', 'tests']
from posta_supervisor_owner_revision_test import SELECTION, IDENTITY, LAUNCH, RUNTIME
from scripts.posta_supervisor_operation_scope import _canonical
from scripts.posta_supervisor_owner_revision import OwnerRevisionNegotiation, validate_launcher

session = OwnerRevisionNegotiation(SELECTION)
launcher = session.respond(LAUNCH, IDENTITY, SELECTION)
pin = dict(identity=IDENTITY, selection=SELECTION, launcherRequestId=LAUNCH['requestId'],
           launcherSha256=validate_launcher(LAUNCH, launcher, SELECTION))
runtime = session.respond(RUNTIME, IDENTITY.copy(), SELECTION.copy())
session.close()
sys.stdout.buffer.write(_canonical(pin) + _canonical(launcher) + _canonical(runtime))
`], {cwd: new URL('../', import.meta.url), timeout: 10000});
const first = output.indexOf(10) + 1;
const second = output.indexOf(10, first) + 1;
const pin = JSON.parse(output.subarray(0, first).toString());
const launchBytes = output.subarray(first, second);
const runtimeBytes = output.subarray(second);
const runtimeId = 'e'.repeat(32);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const frame = value => Buffer.from(JSON.stringify(value)+'\n');

test('Python FD6 replies match the JS verifier and grant no capability', () => {
  assert.equal(sha(launchBytes), pin.launcherSha256);
  assert.equal(pin.launcherSha256, 'b6b89df613b8a7e3b162bc5e89e72d40510f893d6b4b9d88e7bb94b296d3452b');
  const selection = Object.fromEntries(Object.entries(pin.selection).reverse());
  const report = verify({...pin, selection}, runtimeId, runtimeBytes);
  assert.deepEqual(report, {
    mode:'closed', grant:false, send:false, ack:false, deletePermitted:false,
    selectionSha256:'385bee099a57efce542893bc81437be0fd42abc732d4a4d65b2b3c65703b6fb1',
  });
  assert.ok(Object.isFrozen(report));
});

test('runtime requires one byte-exact canonical frame including the terminating LF', () => {
  const raw = runtimeBytes.toString();
  const reversed = Object.fromEntries(Object.entries(JSON.parse(raw)).reverse());
  const corrupt = Buffer.from(runtimeBytes);
  corrupt[5] = 0xff;
  for (const bytes of [
    runtimeBytes.subarray(0,-1), Buffer.concat([runtimeBytes, runtimeBytes]), corrupt,
    Buffer.from(raw.replace('\n','\r\n')), Buffer.from(' '+raw), frame(reversed),
    Buffer.from(raw.replace('{"ack":false', '{"ack":false,"ack":false')),
    Buffer.from(raw.replace('"senderInode":100', '"senderInode":100.0')),
    Buffer.alloc(4097), new Uint8Array(runtimeBytes), raw,
  ]) {
    assert.throws(() => verify(pin, runtimeId, bytes));
  }
});

test('runtime refuses launcher replay, wrong versions, request IDs, permissions and links', () => {
  const runtime = JSON.parse(runtimeBytes.toString());
  assert.throws(() => verify(pin, runtimeId, launchBytes));
  assert.throws(() => verify(pin, '0'.repeat(32), runtimeBytes));
  for (const change of [
    ...['V4','V5','V6'].map(version => ({protocol:'POSTA_SUPERVISOR_OPERATION_SCOPE_'+version})),
    {phase:'launcher'}, {op:'begin'}, {mode:'normal'}, {profile:'other'}, {pairVerified:false},
    {ack:true}, {send:true}, {grant:true}, {deletePermitted:true}, {grant:0}, {extra:null},
    {launcherSha256:null}, {selectionSha256:'0'.repeat(64)}, {launcherSha256:undefined},
    {identity:{...pin.identity, scopeInode:56}},
  ]) {
    assert.throws(() => verify(pin, runtimeId, frame({...runtime, ...change})));
  }
  for (const requestId of [pin.launcherRequestId, 'F'.repeat(32), 'e'.repeat(31), null]) {
    assert.throws(() => verify(pin, requestId, frame({...runtime, requestId})));
  }
});

test('each selection and inventory field must match the pinned Python launcher', () => {
  for (const field of ['identity','selection']) {
    for (const [key,value] of Object.entries(pin[field])) {
      const changed = typeof value === 'number' ? value - 1 : '9'+value.slice(1);
      const input = {...pin, [field]:{...pin[field], [key]:changed}};
      assert.throws(() => verify(input, runtimeId, runtimeBytes), key);
    }
  }
  for (const change of [
    {launcherRequestId:'0'.repeat(32)}, {launcherSha256:'0'.repeat(64)}, {extra:true},
    {identity:new Proxy(pin.identity,{})}, {selection:{...pin.selection, extra:false}},
  ]) {
    assert.throws(() => verify({...pin,...change}, runtimeId, runtimeBytes));
  }
  let accessed = false;
  const input = {...pin, get identity() { accessed = true; return pin.identity; }};
  assert.throws(() => verify(input, runtimeId, runtimeBytes));
  assert.equal(accessed, false);
});

// Preserve Python's sorted key order while replacing existing scalar fields.
// Recompute both links so schema refusals cannot pass on a stale hash alone.
function relink(input) {
  const selectionSha256 = sha(frame(input.selection));
  const changes = {identity:input.identity, selectionSha256};
  const launcher = {...JSON.parse(launchBytes.toString()), ...changes, requestId:input.launcherRequestId};
  const launcherSha256 = sha(frame(launcher));
  const runtime = {...JSON.parse(runtimeBytes.toString()), ...changes, launcherSha256};
  return verify({...input, launcherSha256}, runtimeId, frame(runtime));
}

test('consistent hashes cannot authorize malformed identity or an unsupported catalogue', () => {
  assert.deepEqual(relink(pin), verify(pin, runtimeId, runtimeBytes));
  for (const change of [
    {coordinatorInode:pin.identity.senderInode}, {senderInode:0}, {scopeInode:2**53},
    {supervisorInvocationId:pin.identity.senderInvocationId}, {senderInvocationId:'A'.repeat(32)},
    {localGeneration:pin.identity.localGeneration.replace('-4','-5')},
    {bootId:pin.identity.bootId.replace('-8','-7')}, {releaseSha256:'a'.repeat(63)},
  ]) {
    assert.throws(() => relink({...pin, identity:{...pin.identity, ...change}}));
  }
  for (const change of [
    {storeId:'other'}, {schemaVersion:'0018'}, {checkpointVersion:1},
    {planSha256:'0'.repeat(64)}, {catalogueSha256:'1'.repeat(64)}, {originSha256:'x'.repeat(64)},
    {mainDev:'01'}, {mainIno:'18446744073709551616'}, {actor:'a b'}, {tenantId:'tenant:1'},
  ]) {
    assert.throws(() => relink({...pin, selection:{...pin.selection, ...change}}));
  }
  assert.throws(() => relink({...pin, launcherRequestId:'a'.repeat(33)}));
});

test('a transcript or a caller-supplied check cannot stand in for the live FD6 session', () => {
  const report = verify(pin, runtimeId, runtimeBytes);
  let invoked = false;
  for (const fake of [null, report, {report, check:() => { invoked = true; }}]) {
    assert.throws(() => assertClosedOwnerRevisionSelection(fake, pin.selection));
  }
  assert.equal(invoked, false);
});
