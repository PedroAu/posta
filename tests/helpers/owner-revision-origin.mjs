import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readSync,
  readFileSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { negotiateClosedOwnerRevision, negotiateClosedOwnerRevisionLive } from '../../server/intake/operational-owner-revision-scope.mjs';
import { assertOperationalV2DispatchClient, createOperationalV2DispatchChannelFixture, createOperationalV2DispatchClient } from '../../server/intake/operational-v2-dispatch-client.mjs';
import { buildOperationalV2AuthorityResponse, captureOperationalV2AuthorityRequest } from '../../server/intake/operational-v2-authority-protocol.mjs';
import { loadOperationalV2CoordinatorArtifactsFixture } from '../../server/intake/operational-v2-coordinator-artifact-loader-engine.mjs';
import { createOperationalV2WitnessChannelFixture } from '../../server/intake/operational-v2-witness-channel.mjs';
import { createOperationalV2CoordinatorWitnessSessionFixture } from '../../server/intake/operational-v2-coordinator-witness-session.mjs';
import { witnessRequestForObservation } from '../../server/intake/operational-v2-witness-channel-protocol.mjs';
import { createOperationalV2AuthorityFixture } from './operational-v2-authority-fixture.mjs';
import { artifactNames, createOperationalV2CoordinatorArtifactMaterial } from './operational-v2-coordinator-artifact-material.mjs';
import { mainCheckpointHistoricalFinalizationFixture } from './main-checkpoint-migration-fixture.mjs';
import { snapshots } from './owner-revision-snapshots.mjs';
import { pinSnapshots } from './owner-revision-pinned.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export function isolateOwnerRevision(t, fileURL, timeout = 60000) {
  if (process.argv[2] === '--local-fd6') {
    t.after(() => process.stdout.write('isolated owner session completed\n'));
    return false;
  }
  const pattern = t.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Run outside the test runner's descriptor space. No listener or network.
  const child = spawnSync('python3', ['-I','-B','-c',`
import os, socket, sys
scope, supervisor = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
peer, sender = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
for sock, fd in ((sender, 35), (peer, 34), (supervisor, 7), (scope, 6)):
  sock.setblocking(False)
  os.dup2(sock.fileno(), fd, inheritable=True)
os.environ.pop('NODE_TEST_CONTEXT', None)
os.environ['INVOCATION_ID'] = '5' * 32
os.execv(sys.argv[1], sys.argv[1:])
`, process.execPath, `--test-name-pattern=^${pattern}$`, fileURLToPath(fileURL), '--local-fd6'],
  {encoding:'utf8', timeout});
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr + child.stdout);
  assert.match(child.stdout, /isolated owner session completed/);
  return true;
}

export async function negotiateSnapshotSelection(pair) {
  const identity = {
    localGeneration:'11111111-1111-4111-b111-111111111111', bootId:'22222222-2222-4222-8222-222222222222',
    supervisorInvocationId:'3'.repeat(32), senderInvocationId:'4'.repeat(32), coordinatorInvocationId:'5'.repeat(32),
    scopeInode:fstatSync(6).ino, coordinatorInode:fstatSync(34).ino, senderInode:fstatSync(35).ino,
    releaseSha256:'c'.repeat(64),
  };
  const frame = value => Buffer.from(JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item) + '\n');
  const negotiate = pair.active ? negotiateClosedOwnerRevisionLive : negotiateClosedOwnerRevision;
  const launcher = {
    protocol:pair.active ? 'POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V2' : 'POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V1', op:'mode', phase:'launcher', requestId:'d'.repeat(32),
    mode:'closed', profile:'owner-test-v1', identity, pairVerified:false, grant:false, ack:false, deletePermitted:false,
    send:false, selectionSha256:sha(frame(pair.selection)), launcherSha256:null,
  };
  const launcherSha256 = sha(frame(launcher));
  const pending = negotiate({selection:pair.selection, identity, launcherRequestId:launcher.requestId, launcherSha256});
  const packet = Buffer.alloc(4097);
  const request = JSON.parse(packet.subarray(0, readSync(7, packet)));
  assert.deepEqual(request, {protocol:'POSTA_SUPERVISOR_OPERATION_SCOPE_V1',op:'mode',phase:'runtime',requestId:request.requestId});
  writeSync(7, frame({...launcher, phase:'runtime', requestId:request.requestId, pairVerified:true, launcherSha256}));
  return pending;
}

// Materialize test credentials with the same byte pins as the host loader.
function pinnedAuthority(t, fixture, restart) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'posta-revision-origin-')));
  const directory = join(root, 'credentials');
  mkdirSync(directory, {mode:0o700});
  t.after(() => { chmodSync(directory, 0o700); rmSync(root, {recursive:true, force:true}); });
  const material = createOperationalV2CoordinatorArtifactMaterial(fixture);
  for (const [key, suffix] of Object.entries(artifactNames)) {
    const bytes = material.artifacts[key];
    material.anchor[`${key}Sha256`] = sha(bytes);
    writeFileSync(join(directory, `posta-authority-v2-${suffix}`), bytes, {mode:0o400});
  }
  const bytes = Buffer.from(JSON.stringify(material.anchor)), pin = join(root, 'pin');
  writeFileSync(join(directory, 'posta-authority-v2-anchor.json'), bytes, {mode:0o400});
  writeFileSync(pin, sha(bytes)+'\n', {mode:0o444});
  chmodSync(directory, 0o500);
  if (restart) restart.credentials = {directory,pin};
  const pinFd = openSync(pin, 'r');
  t.after(() => closeSync(pinFd));
  return loadOperationalV2CoordinatorArtifactsFixture({directory, pinFd, uid:process.getuid(), gid:process.getgid()});
}

// Only synthetic table rows cross an adapter reboot. This models restart on
// private temporary storage, not a power-loss durability or cloud test.
function tableStorage(t,restart) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'posta-owner-authority-')));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const path = join(root,'table.json');
  restart.recordsPath = path;
  return {
    persist(rows) {
      writeFileSync(path+'.new',JSON.stringify(rows),{flag:'wx',mode:0o600,flush:true});
      renameSync(path+'.new',path);
    },
    restore() { return JSON.parse(readFileSync(path,'utf8')); },
  };
}

// Only inside the isolated child. The backend receives a synthetic local
// table and the fixture supplies both signed witness responses locally.
async function backendRole(task) {
  process.env.NODE_ENV = 'production';
  process.env.AWS_LAMBDA_FUNCTION_NAME = 'synthetic-owner-origin';
  delete process.env.POSTA_TEST_SLICE;
  try { return await task(); }
  finally {
    process.env.NODE_ENV = 'test';
    process.env.POSTA_TEST_SLICE = '1';
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  }
}

// Only the current, in-process FD23 peer can use this verified handover.
// Serialized fixture material and references retained across reboot fail.
const peerHandovers = new WeakMap();
export async function withOwnerRevisionBackend(backend, task) {
  assert.equal(process.argv[2], '--local-fd6');
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(process.env.POSTA_TEST_SLICE, '1');
  assert.equal(process.env.AWS_LAMBDA_FUNCTION_NAME, undefined);
  const handover = peerHandovers.get(backend);
  assert.ok(handover);
  const result = await backendRole(() => task(handover));
  assert.ok(peerHandovers.get(backend) === handover);
  return result;
}

export async function createOwnerRevisionOrigin(t, {physical = false, changeProof, live, restart} = {}) {
  assert.equal(process.argv[2], '--local-fd6');
  const {createOperationalV2FixtureState} = await import('./operational-v2-fixture-state.mjs');
  const {createOperationalV2InspectedDynamoAuthority} = await import('../../server/intake/inspected-dynamo-authority.mjs');
  let fixture, artifacts;
  let pair = await snapshots(t, {useV2Identity:true, mutate:live?.seed, async authorityFactory({oldHead, newRoot, targetKey}) {
    fixture = await backendRole(() => createOperationalV2AuthorityFixture({
      handoverOverrides:{oldHead, newGenesis:{position:'0', version:'42', commitment:'0'.repeat(64), snapshot:newRoot}},
      genesisIntegrityKey:targetKey,
    }));
    artifacts = pinnedAuthority(t, fixture, restart);
    const {verifiedHandover} = artifacts;
    return {verifiedHandover, finalizationBytes:mainCheckpointHistoricalFinalizationFixture(verifiedHandover)};
  }});
  if (physical || live) pair = await pinSnapshots(t, pair, changeProof,live?.sessionKeys);
  if (live) pair = live.open(t, pair);
  const storage = live && restart && tableStorage(t,restart);
  let adapters;
  async function shutdown() {
    const previous = adapters;
    adapters = undefined;
    if (previous) await Promise.all(previous.close.map(close => close()));
  }
  t.after(shutdown);
  const session = await negotiateSnapshotSelection(pair);
  const calls = [], responses = [];
  async function connect({mutateRows, mutateReply} = {}) {
    const current = adapters;
    assert.ok(current);
    const witnessTransport = {
      async exchange(request) {
        assert.ok(current === adapters);
        const {protocol, id, op, kind} = request;
        const observation = await fixture.observerFetch(fixture.environment[`${kind}WitnessEndpoint`],
          {body:JSON.stringify(witnessRequestForObservation(request))});
        return Buffer.from(JSON.stringify({protocol, id, op, kind, signedObservation:await observation.json()}));
      },
      async close() {},
    };
    const witness = createOperationalV2CoordinatorWitnessSessionFixture(artifacts,
      createOperationalV2WitnessChannelFixture(witnessTransport));
    current.close.push(() => witness.close());
    const bindings = await witness.resolveBindings();
    const table = current.table ?? createOperationalV2FixtureState(fixture);
    let method;
    const backend = await backendRole(() => createOperationalV2InspectedDynamoAuthority({
      bindings:fixture.bindings, verifiedHandover:fixture.verifiedHandover, timeoutMs:2000, assertDispatchAllowed:() => true,
      client:{config:table.client.config, async send(command) {
        assert.ok(['DescribeTableCommand','TransactGetItemsCommand'].includes(command.constructor.name));
        const result = await table.client.send(command);
        if (result.Responses) mutateRows?.(method, result.Responses);
        return result;
      }},
    }));
    current.close.push(() => backend.closeAndWait());
    const transport = {async exchange(operation, body) {
      assert.ok(current === adapters);
      method = operation;
      const request = captureOperationalV2AuthorityRequest(method, JSON.parse(body));
      calls.push({method, request});
      assert.ok(['observeHead','observeFinalization'].includes(method));
      const result = await backendRole(() => backend[method](request.payload));
      const reply = buildOperationalV2AuthorityResponse(method, request, body, result);
      const bytes = Buffer.from(JSON.stringify(reply));
      responses.push(bytes);
      return mutateReply ? mutateReply(method, bytes) : bytes;
    }};
    // Only wire exchanges and paths cross into the restart harness. Each new
    // process must re-load artifacts, verify witness replies and bind a client.
    if (restart) Object.assign(restart,{
      witness:witnessTransport.exchange,read:transport.exchange,
      backend:{artifacts:fixture.artifacts,environment:fixture.environment},
      async observer(url,body) {
        assert.ok(current === adapters);
        return (await fixture.observerFetch(url,{body})).text();
      },
      async dynamo(name,input) {
        assert.ok(current === adapters);
        assert.ok(['DescribeTableCommand','TransactGetItemsCommand','TransactWriteItemsCommand'].includes(name));
        const sdk = await import('@aws-sdk/client-dynamodb');
        return table.client.send(new sdk[name](input));
      },
    });
    if (restart) {
      const peer = Object.freeze(restart.backend);
      peerHandovers.set(peer, fixture.verifiedHandover);
      current.close.push(() => peerHandovers.delete(peer));
    }
    const channel = createOperationalV2DispatchChannelFixture(transport);
    const client = createOperationalV2DispatchClient({bindings, verifiedHandover:artifacts.verifiedHandover, channel});
    if (restart) restart.authority = assertOperationalV2DispatchClient(client, "host");
    current.close.push(() => client.closeAndWait());
    return client;
  }
  async function boot(restore) {
    const table = live && createOperationalV2FixtureState(fixture,{restore,persist:storage?.persist});
    const current = {table,close:[]};
    adapters = current;
    if (live) {
      const writer = await backendRole(() => createOperationalV2InspectedDynamoAuthority({
        bindings:fixture.bindings, verifiedHandover:fixture.verifiedHandover, timeoutMs:2000,
        assertDispatchAllowed:() => current === adapters, client:table.client,
      }));
      current.writer = writer;
      current.close.push(() => writer.closeAndWait());
      if (restart) {
        const recoveryAdapter = allowed => async (method,payload) => {
          assert.ok(current === adapters);
          if (method === 'discoverPrepared') assert.deepEqual(payload,{});
          else {
            assert.ok(allowed.includes(method));
            assert.equal(payload.operationType,'auth-session');
          }
          const result = await backendRole(() => writer[method](payload));
          if (result.operation) assert.equal(result.operation.operationType,'auth-session');
          return result;
        };
        restart.recover = recoveryAdapter(['observe','observeFinalizationPrepared','confirm']);
        restart.cancel = recoveryAdapter(['observe','claimCancellation','finalizeCancellation']);
      }
    }
    return connect();
  }
  if (live) {
    live.attach((method, payload) => {
      assert.ok(['reserve','observe','confirm'].includes(method));
      assert.equal(payload.operationType,'auth-session');
      const {writer} = adapters;
      return backendRole(() => writer[method](payload));
    });
    if (restart) restart.reboot = async () => {
      assert.ok(adapters);
      await shutdown();
      return boot(storage.restore);
    };
  }
  return {pair, session, client:await boot(), calls, responses, connect};
}
