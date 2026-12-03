import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants, createHash, sign, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	DescribeTableCommand,
	TransactGetItemsCommand,
	TransactWriteItemsCommand,
} from "@aws-sdk/client-dynamodb";
import { operationalAuthorityGenerationRecordBytes } from "../server/intake/operational-authority-handover-closed-contract.mjs";
import {
	buildOperationalV2AuthorityRequest,
	captureOperationalV2AuthorityResponse,
	deriveOperationalV2AuthorityIdentity,
	operationalV2AuthorityRequestSigningBytes,
} from "../server/intake/operational-v2-authority-protocol.mjs";
import { createOperationalV2MediatorComposition } from "../server/intake/operational-v2-mediator-runtime.mjs";
import { singleAttemptRetryStrategy } from "../server/intake/single-attempt-retry.mjs";
import {
	createOperationalV2AuthorityFixture,
	operationalV2AuthorityFixtureIdentity,
} from "./helpers/operational-v2-authority-fixture.mjs";

import { mainCheckpointHistoricalFinalizationRowsFixture } from './helpers/main-checkpoint-migration-fixture.mjs';

const previousNodeEnv = process.env.NODE_ENV;
const previousLambdaName = process.env.AWS_LAMBDA_FUNCTION_NAME;
process.env.NODE_ENV = "production";
process.env.AWS_LAMBDA_FUNCTION_NAME = "posta-v2-runtime-fixture";

const h = (character) => character.repeat(64);

function description() {
	const { table } = operationalV2AuthorityFixtureIdentity;
	return {
		$metadata: { httpStatusCode: 200 },
		Table: {
			TableName: table.tableName,
			TableId: table.tableId,
			TableArn: `arn:aws:dynamodb:${table.region}:${table.account}:table/${table.tableName}`,
			TableStatus: "ACTIVE",
			DeletionProtectionEnabled: true,
			KeySchema: [
				{ AttributeName: "pk", KeyType: "HASH" },
				{ AttributeName: "sk", KeyType: "RANGE" },
			],
			AttributeDefinitions: [
				{ AttributeName: "pk", AttributeType: "S" },
				{ AttributeName: "sk", AttributeType: "S" },
			],
		},
	};
}

function makeClient(fixture) {
  const historical = mainCheckpointHistoricalFinalizationRowsFixture(fixture.verifiedHandover);
  const extra = new Map(historical.filter(Boolean).map(item => [JSON.stringify([item.pk.S,item.sk.S]),structuredClone(item)]));
	const main = fixture.bindings.main;
	const identity = fixture.identity;
	const stateKey = {
		pk: { S: `INSTALL#${identity.installationId}#STORE#main` },
		sk: { S: "STATE" },
	};
	const rootKey = {
		pk: { S: `FRESHROOT#${identity.installationId}#STORE#main` },
		sk: { S: "MEDIATOR_BINDING" },
	};
	const generationKey = {
		pk: { S: `INSTALL#${identity.installationId}#STORE#main` },
		sk: { S: `GENV2#${identity.generationId}` },
	};
	const genesis = fixture.verifiedHandover.payload.newGenesis;
	const state = {
		...stateKey,
		protocol: { N: "1" },
		installation_id: { S: identity.installationId },
		store_id: { S: "main" },
		generation_id: { S: main.identity.generationId },
		epoch_id: { S: main.identity.epochId },
		version: { N: genesis.version },
		position: { N: genesis.position },
		commitment: { S: genesis.commitment },
		state: { S: "CONFIRMED" },
	};
	const root = {
		...rootKey,
		protocol: { N: "1" },
		installation_id: { S: identity.installationId },
		store_id: { S: "main" },
		generation_id: { S: main.identity.generationId },
		epoch_id: { S: main.identity.epochId },
		root_version: { N: main.expectedRootVersion },
		binding_digest: { S: main.expectedBindingDigest },
		phase: { S: "ACTIVE" },
	};
	const recordBytes = operationalAuthorityGenerationRecordBytes(
		fixture.verifiedHandover.payload,
		true,
	).toString("utf8");
	const generation = {
		...generationKey,
		protocol: { N: "2" },
		record_bytes: { S: recordBytes },
		record_sha256: {
			S: createHash("sha256").update(recordBytes).digest("hex"),
		},
	};
	let ledger;
	const calls = [];
	const client = {
		config: { retryStrategy: async () => singleAttemptRetryStrategy },
		async send(command) {
			calls.push(command);
			if (command instanceof DescribeTableCommand) return description();
			if (command instanceof TransactGetItemsCommand) {
				return {
					$metadata: { httpStatusCode: 200 },
					Responses: command.input.TransactItems.map(({ Get }) => {
						const sk = Get.Key.sk.S;
						if (sk === "STATE") return { Item: structuredClone(state) };
						if (sk.startsWith("OP#"))
							return ledger ? { Item: structuredClone(ledger) } : {};
						if (sk === "MEDIATOR_BINDING")
							return { Item: structuredClone(root) };
						if (sk === `GENV2#${identity.generationId}`)
							return { Item: structuredClone(generation) };
						const record = extra.get(JSON.stringify([Get.Key.pk.S, sk]));
						return record ? {Item: structuredClone(record)} : {};
					}),
				};
			}
			assert.ok(command instanceof TransactWriteItemsCommand);
			assert.equal(
				command.input.TransactItems.filter((item) => item.ConditionCheck)
					.length,
				2,
			);
			for (const action of command.input.TransactItems.filter(
				(item) => item.Update,
			)) {
				const update = action.Update;
				const values = update.ExpressionAttributeValues;
				const stateToken = /#state = :(confirmed|cancelling|prepared)/.exec(
					update.UpdateExpression,
				)?.[1];
				if (update.Key.sk.S === "STATE") {
					state.state = stateToken ? values[`:${stateToken}`] : state.state;
					state.version = values[":next"] ?? state.version;
					state.position = values[":position"] ?? state.position;
					state.commitment = values[":commitment"] ?? state.commitment;
					if (update.UpdateExpression.includes("REMOVE operation_id"))
						delete state.operation_id;
					else if (values[":operation"])
						state.operation_id = values[":operation"];
				} else {
					ledger = {
						...ledger,
						state:
							values[":confirmed"] ?? values[":cancelling"] ?? ledger?.state,
						position: values[":position"] ?? ledger?.position,
						commitment: values[":commitment"] ?? ledger?.commitment,
					};
				}
			}
			const put = command.input.TransactItems.find((item) => item.Put)?.Put;
			if (put) ledger = structuredClone(put.Item);
			return { $metadata: { httpStatusCode: 200 } };
		},
	};
	return { client, calls, state: () => state, ledger: () => ledger, extra, root, generation };
}

function certificateFixture() {
	const directory = mkdtempSync(join(tmpdir(), "posta-v2-runtime-cert-"));
	const keyPath = join(directory, "client.key");
	const certPath = join(directory, "client.crt");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			keyPath,
			"-out",
			certPath,
			"-days",
			"1",
			"-subj",
			"/CN=posta-v2-fixture",
		],
		{ stdio: "ignore" },
	);
	const certificatePem = readFileSync(certPath, "utf8");
	const privateKey = readFileSync(keyPath);
	const certificateSha256 = new X509Certificate(certificatePem).fingerprint256
		.replaceAll(":", "")
		.toLowerCase();
	return { directory, certificatePem, privateKey, certificateSha256 };
}

function eventFor(fixture, certificate, method, request, bodyOverride) {
	const rawPath = `/v2/authority/${method}`;
	const body = bodyOverride ?? JSON.stringify(request);
	const signature = sign(
		"sha256",
		operationalV2AuthorityRequestSigningBytes(
			fixture.identity.apiId,
			rawPath,
			body,
		),
		{
			key: certificate.privateKey,
			padding: constants.RSA_PKCS1_PSS_PADDING,
			saltLength: 32,
		},
	).toString("base64url");
	return {
		version: "2.0",
		rawPath,
		rawQueryString: "",
		routeKey: `POST ${rawPath}`,
		isBase64Encoded: false,
		headers: {
			"content-type": "application/json",
			"x-posta-signature": signature,
		},
		requestContext: {
			accountId: fixture.identity.table.account,
			apiId: fixture.identity.apiId,
			http: { method: "POST", path: rawPath },
			authentication: {
				clientCert: { clientCertPem: certificate.certificatePem },
			},
		},
		body,
	};
}

async function compositionFixture() {
	const certificate = certificateFixture();
	const fixture = await createOperationalV2AuthorityFixture({
		certificateSha256: certificate.certificateSha256,
	});
	const simulated = makeClient(fixture);
	const composition = createOperationalV2MediatorComposition({
		client: simulated.client,
		bindings: fixture.bindings,
		verifiedHandover: fixture.verifiedHandover,
		timeoutMs: 500,
		assertDispatchAllowed: () => true,
	});
	return { certificate, fixture, simulated, composition };
}

function requestFor(fixture, method, payload, requestId) {
	const identity = deriveOperationalV2AuthorityIdentity(fixture);
	return buildOperationalV2AuthorityRequest({
		method,
		identity,
		payload,
		requestId,
	});
}

test.after(() => {
	if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = previousNodeEnv;
	if (previousLambdaName === undefined)
		delete process.env.AWS_LAMBDA_FUNCTION_NAME;
	else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambdaName;
});

test("V2 handler performs reserve, confirm and observe through guarded CAS", async () => {
	const f = await compositionFixture();
	try {
		const base = {
			operationId: "operation-v2-http",
			operationType: "nonce",
			expectedVersion: f.fixture.verifiedHandover.payload.newGenesis.version,
			previousCommitment:
				f.fixture.verifiedHandover.payload.newGenesis.commitment,
			previousPosition: f.fixture.verifiedHandover.payload.newGenesis.position,
		};
		const reserve = requestFor(
			f.fixture,
			"reserve",
			base,
			"11111111-1111-4111-8111-111111111111",
		);
		const reserveBody = JSON.stringify(reserve);
		const reserveResponse = await f.composition.handler(
			eventFor(f.fixture, f.certificate, "reserve", reserve, reserveBody),
		);
		assert.equal(reserveResponse.statusCode, 200);
		assert.equal(f.simulated.state().state.S, "PREPARED");
		const confirm = requestFor(
			f.fixture,
			"confirm",
			{ ...base, position: "1", nextCommitment: h("5") },
			"22222222-2222-4222-8222-222222222222",
		);
		const confirmBody = JSON.stringify(confirm);
		const confirmResponse = await f.composition.handler(
			eventFor(f.fixture, f.certificate, "confirm", confirm, confirmBody),
		);
		assert.equal(confirmResponse.statusCode, 200);
		assert.equal(f.simulated.state().state.S, "CONFIRMED");
		const observe = requestFor(
			f.fixture,
			"observe",
			{ ...base, position: "1", nextCommitment: h("5") },
			"33333333-3333-4333-8333-333333333333",
		);
		const observeBody = JSON.stringify(observe);
		const observeResponse = await f.composition.handler(
			eventFor(f.fixture, f.certificate, "observe", observe, observeBody),
		);
		assert.equal(observeResponse.statusCode, 200);
		const parsed = JSON.parse(observeResponse.body);
		assert.equal(parsed.result.remoteState, "CONFIRMED");
		assert.equal(parsed.result.ack, false);
		assert.equal(
			parsed.requestDigest,
			createHash("sha256").update(observeBody).digest("hex"),
		);
		assert.equal(
			f.simulated.calls.filter(
				(call) => call instanceof TransactWriteItemsCommand,
			).length,
			2,
		);
	} finally {
		await f.composition.closeAndWait();
		rmSync(f.certificate.directory, { recursive: true, force: true });
	}
});

test("V2 handler rejects route/context/content/signature mismatches before CAS", async () => {
	const f = await compositionFixture();
	try {
		const request = requestFor(
			f.fixture,
			"reserve",
			{
				operationId: "operation-v2-negative",
				operationType: "nonce",
				expectedVersion: f.fixture.verifiedHandover.payload.newGenesis.version,
				previousCommitment:
					f.fixture.verifiedHandover.payload.newGenesis.commitment,
				previousPosition:
					f.fixture.verifiedHandover.payload.newGenesis.position,
			},
			"44444444-4444-4444-8444-444444444444",
		);
		const valid = eventFor(f.fixture, f.certificate, "reserve", request);
		for (const changed of [
			{ rawQueryString: "x=1" },
			{ routeKey: "POST /v2/authority/observe" },
			{
				requestContext: {
					...valid.requestContext,
					http: { method: "POST", path: "/other" },
				},
			},
			{ headers: { ...valid.headers, "content-type": "text/plain" } },
			{
				requestContext: {
					...valid.requestContext,
					accountId: "000000000000",
				},
			},
			{ headers: { ...valid.headers, "x-posta-signature": "0".repeat(342) } },
		]) {
			const response = await f.composition.handler({ ...valid, ...changed });
			assert.equal(response.statusCode, 403);
		}
		assert.equal(
			f.simulated.calls.filter(
				(call) => call instanceof TransactWriteItemsCommand,
			).length,
			0,
		);
	} finally {
		await f.composition.closeAndWait();
		rmSync(f.certificate.directory, { recursive: true, force: true });
	}
});

test("V2 handler rejects identity mismatch and leaves no HTTP ACK", async () => {
	const f = await compositionFixture();
	try {
		const request = requestFor(
			f.fixture,
			"reserve",
			{
				operationId: "operation-v2-identity",
				operationType: "nonce",
				expectedVersion: f.fixture.verifiedHandover.payload.newGenesis.version,
				previousCommitment:
					f.fixture.verifiedHandover.payload.newGenesis.commitment,
				previousPosition:
					f.fixture.verifiedHandover.payload.newGenesis.position,
			},
			"55555555-5555-4555-8555-555555555555",
		);
		const forged = {
			...request,
			identity: { ...request.identity, generationId: "old-generation" },
		};
		const response = await f.composition.handler(
			eventFor(f.fixture, f.certificate, "reserve", forged),
		);
		assert.equal(response.statusCode, 403);
		assert.equal(JSON.parse(response.body).error, "unavailable");
		assert.equal(f.composition.status().ack, false);
	} finally {
		await f.composition.closeAndWait();
		rmSync(f.certificate.directory, { recursive: true, force: true });
	}
});


test('live finalization route authenticates handover after main commits and independent DLQ progress', async () => {
 const f=await compositionFixture();
 try {
  const p=f.fixture.verifiedHandover.payload;
  const query=async(payload)=>{
   const req=requestFor(f.fixture,'observeFinalization',payload,'55555555-5555-4555-8555-555555555555');
   return f.composition.handler(eventFor(f.fixture,f.certificate,'observeFinalization',req,JSON.stringify(req)));
  };
  const genesis={expectedVersion:p.newGenesis.version,previousPosition:p.newGenesis.position,previousCommitment:p.newGenesis.commitment};
  assert.equal(JSON.parse((await query(genesis)).body).result.remoteState,'CONFIRMED');
  Object.assign(f.simulated.state(),{version:{N:String(BigInt(p.newGenesis.version)+2n)},position:{N:'1'},commitment:{S:h('9')}});
  const queueKey=JSON.stringify([`DLQ#${p.installationId}`,'LATEST_OPERATION']);
  f.simulated.extra.set(queueKey,{pk:{S:`DLQ#${p.installationId}`},sk:{S:'LATEST_OPERATION'},state:{S:'INFLIGHT'}});
  const current={expectedVersion:f.simulated.state().version.N,previousPosition:'1',previousCommitment:h('9')};
  assert.equal(JSON.parse((await query(current)).body).result.remoteState,'CONFIRMED');
  assert.equal(JSON.parse((await query(genesis)).body).result.remoteState,'UNCERTAIN');
  const reads=f.simulated.calls.filter(call=>call instanceof TransactGetItemsCommand);
  for(const call of reads){
   assert.equal(call.input.TransactItems.length,6);
   assert.equal(new Set(call.input.TransactItems.map(({Get})=>JSON.stringify(Get.Key))).size,6);
   assert.ok(call.input.TransactItems.every(({Get})=>!['LATEST_OPERATION','OWNER','RESERVATION'].includes(Get.Key.sk.S)));
  }
  assert.equal(f.simulated.calls.filter(call=>call instanceof DescribeTableCommand).length,6);
  assert.equal(f.simulated.calls.filter(call=>call instanceof TransactWriteItemsCommand).length,0);
 }finally{await f.composition.closeAndWait();rmSync(f.certificate.directory,{recursive:true,force:true});}
});

test('live finalization refuses changed roots, receipt, predecessor and successor generation or signed identity', async()=>{
 for(const which of ['main-root','new-generation','receipt','old-generation','dlq-root','identity']){
  const f=await compositionFixture();
  try{
   const p=f.fixture.verifiedHandover.payload;
   if(which==='main-root')f.simulated.root.phase.S='HANDOVER';
   if(which==='new-generation')f.simulated.generation.record_sha256.S=h('0');
   if(which==='receipt')f.simulated.extra.get(JSON.stringify([`HANDOVER#${p.handoverId}`,'RECEIPT'])).declaration_digest.S=h('0');
   if(which==='old-generation')f.simulated.extra.get(JSON.stringify([`INSTALL#${p.installationId}#STORE#main`,`GENV2#${p.oldGenerationId}`])).record_sha256.S=h('0');
   if(which==='dlq-root')f.simulated.extra.get(JSON.stringify([`DLQROOT#${p.installationId}`,'BINDING'])).phase.S='HANDOVER';
   let req=requestFor(f.fixture,'observeFinalization',{expectedVersion:p.newGenesis.version,previousPosition:p.newGenesis.position,previousCommitment:p.newGenesis.commitment},'66666666-6666-4666-8666-666666666666');
   if(which==='identity')req={...req,identity:{...req.identity,generationId:'other-generation'}};
   const reply=await f.composition.handler(eventFor(f.fixture,f.certificate,'observeFinalization',req,JSON.stringify(req)));
   assert.ok(reply.statusCode!==200 || JSON.parse(reply.body).result.remoteState!=='CONFIRMED',which);
   assert.equal(f.simulated.calls.filter(call=>call instanceof TransactWriteItemsCommand).length,0);
   if(which==='identity')assert.equal(f.simulated.calls.length,0);
  }finally{await f.composition.closeAndWait();rmSync(f.certificate.directory,{recursive:true,force:true});}
 }
});

test('prepared finalization proves exact remote predecessor/OP in one read and never claims the local next commitment',async()=>{
 const f=await compositionFixture();
 try{
  const p=f.fixture.verifiedHandover.payload;
  const base={operationId:'pending-main',operationType:'consent-grant',expectedVersion:p.newGenesis.version,previousPosition:p.newGenesis.position,previousCommitment:p.newGenesis.commitment};
  const call=async(method,payload)=>{const req=requestFor(f.fixture,method,payload,'77777777-7777-4777-8777-777777777777');return f.composition.handler(eventFor(f.fixture,f.certificate,method,req,JSON.stringify(req)));};
  assert.equal((await call('reserve',base)).statusCode,200);
  const local={...base,position:'1',nextCommitment:h('7')};
  const start=f.simulated.calls.length;
  let reply=await call('observeFinalizationPrepared',local);
  assert.equal(reply.statusCode,200);assert.equal(JSON.parse(reply.body).result.remoteState,'PREPARED');
  assert.equal(JSON.parse(reply.body).result.admission,false);
  const calls=f.simulated.calls.slice(start);
  assert.deepEqual(calls.map(c=>c.constructor.name),['DescribeTableCommand','TransactGetItemsCommand','DescribeTableCommand']);
  assert.equal(calls[1].input.TransactItems.length,7);
  assert.equal(new Set(calls[1].input.TransactItems.map(({Get})=>JSON.stringify(Get.Key))).size,7);
  // That proposed value is NOT in remote PREPARED rows; loader must derive it
  // exclusively from the authenticated local journal, never from API input.
  reply=await call('observeFinalizationPrepared',{...local,nextCommitment:h('8')});
  assert.equal(JSON.parse(reply.body).result.remoteState,'PREPARED');
  for(const patch of [{operationId:'missing'},{operationType:'nonce'},{expectedVersion:String(BigInt(base.expectedVersion)+1n)},{previousCommitment:h('0')},{previousPosition:'1'},{position:'2'}]){
   reply=await call('observeFinalizationPrepared',{...local,...patch});
   assert.equal(reply.statusCode,200);assert.equal(JSON.parse(reply.body).result.remoteState,'UNCERTAIN');
  }
  await call('confirm',local);
  reply=await call('observeFinalizationPrepared',local);
  assert.equal(reply.statusCode,200);assert.equal(JSON.parse(reply.body).result.remoteState,'UNCERTAIN');
 }finally{await f.composition.closeAndWait();rmSync(f.certificate.directory,{recursive:true,force:true});}
});

test('prepared finalization fails on lineage replacement, missing OP, table swap or timeout',async()=>{
 for(const attack of ['new-generation','receipt','missing-op','table-swap','timeout']){
  const f=await compositionFixture();
  try{
   const p=f.fixture.verifiedHandover.payload;
   const base={operationId:'pending-main',operationType:'consent-grant',expectedVersion:p.newGenesis.version,previousPosition:p.newGenesis.position,previousCommitment:p.newGenesis.commitment};
   const call=async(method,payload)=>{const req=requestFor(f.fixture,method,payload,'88888888-8888-4888-8888-888888888888');return f.composition.handler(eventFor(f.fixture,f.certificate,method,req,JSON.stringify(req)));};
   await call('reserve',base);
   const send=f.simulated.client.send.bind(f.simulated.client);let descriptions=0;
   f.simulated.client.send=async(command)=>{
    const result=await send(command);
    if(command instanceof DescribeTableCommand && ++descriptions===2 && attack==='table-swap')result.Table.TableId='00000000-0000-4000-8000-000000000000';
    if(command instanceof TransactGetItemsCommand){
     if(attack==='new-generation')result.Responses[6].Item.record_sha256.S=h('0');
     if(attack==='receipt')result.Responses[3].Item.declaration_digest.S=h('0');
     if(attack==='missing-op')result.Responses[1]={};
     if(attack==='timeout')await new Promise(resolve=>setTimeout(resolve,550));
    }
    return result;
   };
   const reply=await call('observeFinalizationPrepared',{...base,position:'1',nextCommitment:h('9')});
   assert.ok(reply.statusCode!==200 || JSON.parse(reply.body).result.remoteState!=='PREPARED',attack);
  }finally{await f.composition.closeAndWait();rmSync(f.certificate.directory,{recursive:true,force:true});}
 }
});
