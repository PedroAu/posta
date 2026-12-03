// Synthetic integration only: endpoint is fixed to an isolated Docker alias.
// No environment/profile credential chain and no configurable AWS endpoint.
import assert from 'node:assert/strict';
import { createHash, createPublicKey, createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { promisify } from 'node:util';
import { DynamoDBClient, CreateTableCommand, PutItemCommand, GetItemCommand, ScanCommand, DeleteItemCommand, TransactWriteItemsCommand, TransactGetItemsCommand } from '@aws-sdk/client-dynamodb';
import { singleAttemptRetryStrategy } from '../../server/intake/single-attempt-retry.mjs';
import { buildOperationalSpoolKeyReservation as build, inspectOperationalSpoolKeyReservation as inspect } from '../../server/intake/operational-spool-key-reservation.mjs';
import { inspectOperationalSpoolKeyIndex as audit } from '../../server/intake/operational-spool-key-index-audit.mjs';
import { reconcileOperationalSpoolKeyReservation as reconcile } from '../../server/intake/operational-spool-key-reconciliation.mjs';
import { createSpoolKeyReservationFixture as reservationFixture } from './spool-key-reservation-fixture.mjs';
import { createDynamoLocalDropProxy } from './dynamo-local-drop-proxy.mjs';
import { provisionSpoolKeyWitnessStore, openSpoolKeyWitnessStore } from '../../server/intake/spool-key-witness-store.mjs';
import { beginOperationalSpoolKeyWitnessObservation, finishOperationalSpoolKeyWitnessObservation, operationalSpoolKeyWitnessPinsBytes } from '../../server/intake/operational-spool-key-witness.mjs';

if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('fixture unavailable');
const makeClient = (endpoint = 'http://dynamo:8000') => new DynamoDBClient({ endpoint, region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy });
const run = promisify(execFile);
const client = makeClient();
const table = 'posta_spool_registry_fixture';
const witnessSigner=generateKeyPairSync('ed25519');
const witnessPins={authorityDomainId:'fixture-domain',objectId:'global-registry',witnessId:'fixture-independent',observerKeyId:'fixture-issuer',signingKeySha256:createHash('sha256').update(witnessSigner.publicKey.export({type:'spki',format:'der'})).digest('hex')};
const witnessPinsSha256=createHash('sha256').update(operationalSpoolKeyWitnessPinsBytes(witnessPins)).digest('hex');
const fixture=(options={})=>reservationFixture({...options,witnessPinsSha256});
const operationId = n => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const all = async () => {
  const rows = []; let ExclusiveStartKey;
  do { const result = await client.send(new ScanCommand({ TableName: table, ConsistentRead: true, ExclusiveStartKey })); rows.push(...result.Items); ExclusiveStartKey = result.LastEvaluatedKey; } while (ExclusiveStartKey);
  return rows;
};
const write = plan => client.send(new TransactWriteItemsCommand(plan.transaction));
const observe = async input => inspect(input, await client.send(new TransactGetItemsCommand(build(input).observation)));

async function childObserve() {
  const saved = JSON.parse(readFileSync(process.argv[3], 'utf8'));
  const input = { ...saved.input, administrativePublicKey: createPublicKey(saved.input.administrativePublicKey), registryRecords: saved.input.registryRecords.map(raw => Buffer.from(raw,'base64')) };
  assert.equal((await observe(input)).reservationObserved, false);
  const items=await all();
  const result = reconcile(input, { initialGlobalHead: saved.initialGlobalHead, currentGlobalHead: saved.currentGlobalHead, items });
  assert.equal(result.reservationObserved, true); assert.equal(result.materialUnique, false);
  const witness=new DatabaseSync(saved.witnessPath);
  try {
    const signer=createPrivateKey(saved.witnessPrivateKey), config=saved.witnessConfiguration;
    const handle=beginOperationalSpoolKeyWitnessObservation({pins:saved.witnessPins,publicKey:createPublicKey(signer),expectedHead:saved.currentGlobalHead,timeoutMs:5000});
    const response=openSpoolKeyWitnessStore(witness,config,input.administrativePublicKey,signer).observe(handle.request,{currentGlobalHead:saved.currentGlobalHead,items});
    const now=Date.now();
    const verified=finishOperationalSpoolKeyWitnessObservation(handle,response,{lowerMs:now,upperMs:now+1});
    assert.equal(verified.signatureVerified,true);assert.equal(verified.materialUnique,false);
    const after=await client.send(new GetItemCommand({TableName:table,Key:{pk:{S:'SPOOLKEYGLOBAL#fixture-domain'},sk:{S:'HEAD'}},ConsistentRead:true}));
    assert.equal(after.Item.version.N,saved.currentGlobalHead.version);assert.equal(after.Item.digest.S,saved.currentGlobalHead.digest);
    assert.equal(witness.prepare('SELECT version FROM spool_key_witness_head').get().version,saved.currentGlobalHead.version);
  } finally {witness.close();}
  const reopened = JSON.parse((await run('python3', ['/fixture/issuer-probe.py', 'inspect', saved.custodyPath, input.operationId])).stdout);
  assert.equal(reopened.redispatched, false); assert.equal(reopened.prepared.operationDigest, result.operationDigest);
  process.stdout.write(JSON.stringify({ observed: true, historicalInclusion: true, redispatched: false, signedWitnessCurrentHead:true,materialUnique: false }));
}

async function main() {
  for (let attempt = 0; ; attempt++) {
    try {
      await client.send(new CreateTableCommand({ TableName: table, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }] })); break;
    } catch (error) { if (error.code !== 'ECONNREFUSED' || attempt > 40) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
  }
  const first = fixture(); const firstPlan = build(first.input);
  const root = firstPlan.expectedItems[0];
  const initialHead = { ...firstPlan.expectedItems[1], version: { N: first.input.globalHead.version }, digest: { S: first.input.globalHead.digest } };
  // Fixture-only administrative seed; the production builder cannot do this.
  for (const Item of [root, initialHead]) await client.send(new PutItemCommand({ TableName: table, Item, ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)' }));
  await write(firstPlan); assert.equal((await observe(first.input)).reservationObserved, true);
  await write(firstPlan); assert.equal((await all()).length, 9);

  const second = fixture({ pair: first.pair, keys: first.keys, installationId: 'installation-b', operationId: operationId(2), globalHead: firstPlan.nextGlobalHead });
  await assert.rejects(write(build(second.input)), error => error.name === 'TransactionCanceledException');
  const missing = await client.send(new GetItemCommand({ TableName: table, Key: { pk: { S: 'SPOOLKEYREGISTRY#fixture-domain#INSTALL#installation-b' }, sk: { S: 'HEAD' } }, ConsistentRead: true }));
  assert.equal(missing.Item, undefined); assert.equal((await all()).length, 9);

  const left = fixture({ pair: first.pair, installationId: 'installation-c', operationId: operationId(3), globalHead: firstPlan.nextGlobalHead });
  const right = fixture({ pair: first.pair, keys: left.keys, installationId: 'installation-d', operationId: operationId(4), globalHead: firstPlan.nextGlobalHead });
  const races = await Promise.allSettled([write(build(left.input)), write(build(right.input))]);
  assert.equal(races.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(races.filter(result => result.status === 'rejected' && result.reason.name === 'TransactionCanceledException').length, 1);
  const winner = races[0].status === 'fulfilled' ? left : right; const winnerPlan = build(winner.input);

  const lost = fixture({ pair: first.pair, installationId: 'installation-e', operationId: operationId(5), globalHead: winnerPlan.nextGlobalHead });
  const lostPlan = build(lost.input);
  const directory = mkdtempSync('/tmp/posta-spool-registry-');
  const witnessPath=`${directory}/witness.sqlite`;
  const witnessConfiguration={protocol:'POSTA_SPOOL_KEY_WITNESS_STATE_V1',...witnessPins,root:first.input.root,table:first.input.table,initialGlobalHead:first.input.globalHead};
  const witnessDb=new DatabaseSync(witnessPath);
  try {
    provisionSpoolKeyWitnessStore(witnessDb,witnessConfiguration,first.pair.publicKey,witnessSigner.privateKey);
    const handle=beginOperationalSpoolKeyWitnessObservation({pins:witnessPins,publicKey:witnessSigner.publicKey,expectedHead:winnerPlan.nextGlobalHead,timeoutMs:5000});
    openSpoolKeyWitnessStore(witnessDb,witnessConfiguration,first.pair.publicKey,witnessSigner.privateKey).observe(handle.request,{currentGlobalHead:winnerPlan.nextGlobalHead,items:await all()});
  } finally {witnessDb.close();}
  const custodyPath = `${directory}/custody`;
  const preparePath = `${directory}/synthetic-prepare.json`;
  const sha = value => createHash('sha256').update(value).digest('hex');
  writeFileSync(preparePath, JSON.stringify({ intent: { protocol: 'POSTA_SPOOL_KEY_ISSUER_INTENT_V1', operationId: lost.input.operationId,
    configurationSha256: 'a'.repeat(64), operationDigest: lostPlan.operationDigest, transactionBody: JSON.stringify(lostPlan.transaction),
    materialSha256: Object.fromEntries(Object.entries(lost.keys).map(([name, key]) => [name, sha(key)])) },
    materials: Object.fromEntries(Object.entries(lost.keys).map(([name, key]) => [name, key.toString('hex')])) }), { mode: 0o600, flag: 'wx' });
  const durable = JSON.parse((await run('python3', ['/fixture/issuer-probe.py', 'prepare', custodyPath, preparePath])).stdout);
  rmSync(preparePath);
  assert.equal(durable.transactionBody, JSON.stringify(lostPlan.transaction));
  const sockets = new Set();
  const bridge = createServer(downstream => {
    const upstream = connect(8000, 'dynamo'); sockets.add(downstream); sockets.add(upstream);
    downstream.on('error', () => upstream.destroy()); upstream.on('error', () => downstream.destroy());
    downstream.on('close', () => sockets.delete(downstream)); upstream.on('close', () => sockets.delete(upstream));
    downstream.pipe(upstream); upstream.pipe(downstream);
  });
  bridge.listen(18000,'127.0.0.1'); await once(bridge,'listening');
  const proxy = await createDynamoLocalDropProxy(); const dropping = makeClient(`http://127.0.0.1:${proxy.port}`);
  try {
    const pending = dropping.send(new TransactWriteItemsCommand(JSON.parse(durable.transactionBody)));
    const rejected = assert.rejects(pending);
    await proxy.captured; proxy.release(); await proxy.responseDropped; await rejected;
  } finally {
    dropping.destroy(); await proxy.close(); for (const socket of sockets) socket.destroy(); await new Promise(resolve => bridge.close(resolve));
  }
  // Another installation legitimately advances HEAD before the old issuer
  // restarts. Exact-head observation cannot resolve this old immutable OP.
  const advanced = fixture({ pair: first.pair, installationId: 'installation-f', operationId: operationId(6), globalHead: lostPlan.nextGlobalHead });
  const advancedPlan = build(advanced.input);
  await write(advancedPlan);
  try {
    const path = `${directory}/observation.json`;
    writeFileSync(path, JSON.stringify({ input: { ...lost.input, administrativePublicKey: lost.pair.publicKey.export({ type: 'spki', format: 'pem' }), registryRecords: lost.input.registryRecords.map(bytes => bytes.toString('base64')) },
      initialGlobalHead: first.input.globalHead, currentGlobalHead: advancedPlan.nextGlobalHead, custodyPath,
      witnessPath,witnessConfiguration,witnessPins,witnessPrivateKey:witnessSigner.privateKey.export({type:'pkcs8',format:'pem'}) }), { mode: 0o600, flag: 'wx' });
    const child = await run(process.execPath,[process.argv[1],'observe',path],{ timeout: 20000, maxBuffer: 8192 });
    assert.deepEqual(JSON.parse(child.stdout), { observed: true, historicalInclusion: true, redispatched: false,signedWitnessCurrentHead:true, materialUnique: false });
  } finally { rmSync(directory,{recursive:true,force:true}); }
  const beforeRetry = (await all()).length;
  await write(lostPlan); assert.equal((await all()).length,beforeRetry);
  const auditInput = { table: first.input.table, root: first.input.root, initialGlobalHead: first.input.globalHead,
    currentGlobalHead: advancedPlan.nextGlobalHead, administrativePublicKey: first.pair.publicKey, items: await all() };
  assert.equal(audit(auditInput).indexMatchesHistory, true);
  assert.equal(audit({ ...auditInput, currentGlobalHead: { ...advancedPlan.nextGlobalHead, digest: 'f'.repeat(64) } }).indexMatchesHistory, false);
  // Simulate index damage/partial restore without moving the global head.
  const removed = firstPlan.expectedItems.find(row => row.sk.S.startsWith('MATERIAL#'));
  await client.send(new DeleteItemCommand({ TableName: table, Key: { pk: removed.pk, sk: removed.sk } }));
  assert.equal(audit({ ...auditInput, items: await all() }).indexMatchesHistory, false);
  assert.equal((await observe(lost.input)).materialUnique, false);
  process.stdout.write(JSON.stringify({ protocol: 'POSTA_SPOOL_KEY_REGISTRY_LOCAL_PROOF_V1', initialReservation: true, exactRetryNoDuplicate: true,
    sameMaterialCrossInstallationRefused: true, concurrentWinnerCount: 1, actualHttp200ResponseDropped: true,
    intentCustodyFsyncedBeforeDispatch: true, exactTransactionBytesFromLedger: true, globalHeadAdvancedBeforeReconciliation: true,
    freshProcessReobserved: true, reopenedIssuerDidNotRedispatch: true, historyAuditPassed: true, missingMaterialAuditRefused: true, divergentWitnessHeadRefused: true,
    durableWitnessReopened:true, signedCurrentHeadChallengeVerified:true, headReobservedAfterAudit:true,
    aws: false, iamVerified: false, materialUnique: false, productionPersistence: false, ack: false, send: false }) + '\n');
}
try { if (process.argv[2] === 'observe') await childObserve(); else if (process.argv.length === 2) await main(); else throw new Error('fixture unavailable'); }
finally { client.destroy(); }
