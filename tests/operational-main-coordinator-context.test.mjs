import { seedOperationalScheduleFixture } from "./helpers/operational-schedule-seed.mjs";
import { CAMPAIGN_SCHEDULE_STAGING_SQL } from "../server/campaign-schedule-staging-schema.mjs";
import { operationalScheduleOperations } from "../server/intake/operational-schedule-domain.mjs";
import { providerDiagnosticBinding } from "../server/intake/provider-diagnostics-contract.mjs";
import { createProviderDiagnosticsChannelFixture, closeProviderDiagnosticsChannel } from "../server/intake/operational-provider-diagnostics-channel.mjs";
import { executeOperationalScheduleTick } from "../server/intake/operational-main-coordinator-context-engine.mjs";
import { run as runScheduleCli } from "../scripts/schedule-operation-cli.mjs";
import { CURRENT_SCHEMA_SQL } from "../server/migrations/0001-current-schema.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from "../server/campaign-schedule-schema.mjs";
import { SCHEDULE_OPERATIONS_SCHEMA_SQL } from "../server/migrations/0006-schedule-operation-reconciliation.mjs";
import { createCampaignRevision, approveCampaignRevision } from "../server/campaign-approvals.mjs";
import { operationalScheduleStore } from "../server/intake/operational-schedule-domain.mjs";
import {
	createOperationalSupervisorSessionFixture,
	closeOperationalSupervisorSession,
	resolveOperationalSupervisorMode,
    sampleOperationalSupervisorClock,
    assertOperationalSupervisorClock,
} from "../server/intake/operational-supervisor-scope.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { CONSENT_LEDGER_SCHEMA_SQL } from "../server/consent-ledger.mjs";
import { createOperationalApplication } from "../server/operational-application.mjs";
import { run as runConsentCli } from "../scripts/consent-operation-cli.mjs";
import { domainChannelPair } from "./helpers/domain-channel-pair.mjs";
import { runOperationalDomainRequests } from "../server/intake/operational-domain-coordinator.mjs";
import { runOperationalCoordinatorRecovery } from "../server/intake/operational-coordinator-recovery.mjs";
import {
	chmodSync,
	constants,
	mkdirSync,
	mkdtempSync,
	openSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	loadOperationalMainCoordinatorContextFixture,
	executeOperationalMainOperation,
	executeOperationalConsentRequest,
	executeOperationalScheduleRequest,
	assertOperationalMainCoordinatorContext,
} from "../server/intake/operational-main-coordinator-context-engine.mjs";
import { loadOperationalMainCoordinatorContext } from "../server/intake/operational-main-coordinator-context.mjs";
import { FRESHNESS_JOURNAL_SCHEMA } from "../server/intake/journal-schema.mjs";
import { computeMainCommitment } from "../server/intake/main-checkpoint.mjs";
import {
	createFreshnessJournalVerifier,
	deriveFreshnessJournalEntryCommitment,
	closeFreshnessJournalVerifier,
} from "../server/intake/freshness-journal-verifier.mjs";
import {
	createOperationalV2DispatchChannelFixture,
	createOperationalV2DispatchClient,
} from "../server/intake/operational-v2-dispatch-client.mjs";
import {
	buildOperationalV2AuthorityResponse,
	captureOperationalV2AuthorityRequest,
} from "../server/intake/operational-v2-authority-protocol.mjs";
import {
	createOperationalV2AuthorityFixture,
	operationalV2AuthorityFixtureIdentity,
} from "./helpers/operational-v2-authority-fixture.mjs";

const original = Object.fromEntries(
	["NODE_ENV", "POSTA_TEST_SLICE", "AWS_LAMBDA_FUNCTION_NAME"].map((name) => [
		name,
		process.env[name],
	]),
);
test.after(() => {
	for (const [name, value] of Object.entries(original)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("HTTP schedule operations commit intent and cancellation through FD7 with durable UUID replay", async () => {
  const f=await fixture({domain:true,domainApi:true,scheduleApi:true});
  let context,control,pair,server,loop;
  try {
    context=await loadOperationalMainCoordinatorContextFixture(f.config,f.client);
    control=supervisor(context);pair=domainChannelPair();
    loop=runOperationalDomainRequests(pair.coordinator,context,control.session).catch(error=>error);
    server=createOperationalApplication({channel:pair.application,appUrl:'http://127.0.0.1:4311'}).listen(0,'127.0.0.1');
    await new Promise(resolve=>server.once('listening',resolve));
    const call=async(id,body,close=false)=>{
      const response=await fetch(`http://127.0.0.1:${server.address().port}/api/campaigns/campaign/schedule-operations/${id}${close?'/close':''}`,{method:body?'POST':'GET',headers:{'x-posta-request':'1',cookie:'posta_session=legacy-session','content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
      return {status:response.status,value:await response.json()};
    };
    const operation=randomUUID();
    const created=await call(operation,f.schedule);
    assert.equal(created.status,200,JSON.stringify(created));assert.equal(created.value.state,'completed');
    assert.deepEqual(await call(operation,f.schedule),created);
    assert.deepEqual(await call(operation),created);
    const cli=await runScheduleCli(['inspect',`http://127.0.0.1:${server.address().port}`,'campaign',operation],{session:'legacy-session'},(url,options)=>fetch(url,{...options,headers:{...options.headers,origin:'http://127.0.0.1:4311'}}));
    assert.deepEqual(cli,created.value);
    assert.equal((await call(operation,{...f.schedule,mode:'smtp'})).status,409);
    const cancel=await call(randomUUID(),{action:'cancel',intentId:created.value.result.id});
    assert.equal(cancel.value.result.status,'cancelled');
    const closedId=randomUUID(), closed=await call(closedId,f.schedule,true);
    assert.equal(closed.value.state,'closed');assert.deepEqual(await call(closedId,f.schedule),closed);
    const rejectedId=randomUUID(), rejected=await call(rejectedId,{...f.schedule,dueAt:'invalid'});
    assert.equal(rejected.value.state,'rejected');assert.deepEqual(await call(rejectedId,{...f.schedule,dueAt:'invalid'}),rejected);
    assert.equal(f.calls.filter(method=>method==='reserve').length,4);
    assert.equal(context.status().headPosition,'4');
    const read=new DatabaseSync(f.config.mainPath,{readOnly:true});
    try {assert.equal(read.prepare('SELECT count(*) n FROM campaign_schedule_intents').get().n,1);assert.equal(read.prepare('SELECT count(*) n FROM campaign_schedule_audit').get().n,2);assert.equal(read.prepare('SELECT count(*) n FROM jobs').get().n,0);}finally{read.close();}
  } finally {
    pair?.close();if(loop)await loop;
    if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
    if(control)closeOperationalSupervisorSession(control.session);context?.close();await f.cleanup();
  }
});

test("automatic recovery refuses a different prepared operation without confirmation or cancellation", async () => {
	const f = await fixture({
		domain: true,
		loseBeforeConfirmation: true,
		unrelatedPrepared: true,
	});
	let context, control, reopened, recovery;
	try {
		context = await loadOperationalMainCoordinatorContextFixture(
			f.config,
			f.client,
		);
		control = supervisor(context);
		await assert.rejects(
			executeOperationalMainOperation(
				context,
				control.session,
				"consent-grant",
				{
					contact: "c",
					purpose: "marketing",
					actor: "actor",
					evidence: "proof",
				},
			),
		);
		reopened = await f.reopen();
		recovery = supervisor(reopened.context, { mode: "recovery" });
		const before = f.calls.length;
		await assert.rejects(
			runOperationalCoordinatorRecovery(reopened.context, recovery.session),
		);
		assert.deepEqual(f.calls.slice(before), [
			"observeHead",
			"discoverPrepared",
		]);
	} finally {
		for (const value of [control, recovery])
			if (value) closeOperationalSupervisorSession(value.session);
		context?.close();
		if (reopened) {
			reopened.context.close();
			await reopened.client.closeAndWait();
		}
		await f.cleanup();
	}
});

for (const variant of ["digest", "identity", "phase"])
	test(`runtime mode refuses inconsistent ${variant} before any scope`, async () => {
		const f = await fixture({ domain: true });
		let context, control;
		try {
			context = await loadOperationalMainCoordinatorContextFixture(
				f.config,
				f.client,
			);
			control = supervisor(context, {
				mode: "recovery",
				modeReply(value) {
					if (variant === "digest")
						return { ...value, recoveryRequestSha256: null };
					if (variant === "phase") return { ...value, phase: "launcher" };
					return { ...value, identity: { ...value.identity, mainIno: "0" } };
				},
			});
			await assert.rejects(
				resolveOperationalSupervisorMode(control.session, context),
				/unavailable/,
			);
			assert.equal(control.frames.length, 0);
		} finally {
			if (control) closeOperationalSupervisorSession(control.session);
			context?.close();
			await f.cleanup();
		}
	});

test("authenticated recovery mode refuses consent despite confirmed head and cannot be replaced by copied mode", async () => {
	const f = await fixture({ domain: true });
	let context, control;
	try {
		context = await loadOperationalMainCoordinatorContextFixture(
			f.config,
			f.client,
		);
		control = supervisor(context, { mode: "recovery" });
		const mode = await resolveOperationalSupervisorMode(
			control.session,
			context,
		);
		assert.equal(mode.mode, "recovery");
		await assert.rejects(
			resolveOperationalSupervisorMode({ ...mode, mode: "normal" }, context),
		);
		await assert.rejects(
			executeOperationalMainOperation(
				context,
				control.session,
				"consent-grant",
				{
					contact: "c",
					purpose: "marketing",
					actor: "actor",
					evidence: "proof",
				},
			),
		);
		assert.equal(control.frames.length, 0);
		assert.equal(f.calls.filter((method) => method === "reserve").length, 0);
	} finally {
		if (control) closeOperationalSupervisorSession(control.session);
		context?.close();
		await f.cleanup();
	}
});

test("automatic recovery requires an authenticated committed journal and never falls back from genesis", async () => {
	const f = await fixture({ domain: true });
	let context, control;
	try {
		context = await loadOperationalMainCoordinatorContextFixture(
			f.config,
			f.client,
		);
		control = supervisor(context, { mode: "recovery" });
		await assert.rejects(
			runOperationalCoordinatorRecovery(context, control.session),
		);
		assert.equal(
			f.calls.filter((method) =>
				[
					"reserve",
					"confirm",
					"installRecoveryBarrier",
					"claimCancellation",
				].includes(method),
			).length,
			0,
		);
	} finally {
		if (control) closeOperationalSupervisorSession(control.session);
		context?.close();
		await f.cleanup();
	}
});

test("durable schedule UUID survives lost confirmation and reopen without a second intent", async () => {
	const f = await fixture({
		domain: true,
		domainApi: true,
		scheduleApi: true,
		loseConfirmation: true,
	});
	let context, control, recovered, recovery, reopened, retry;
	const request = {
		operation: "schedule.submit",
		operationId: randomUUID(),
		session: "legacy-session",
		payload: { campaign: "campaign", request: f.schedule },
	};
	try {
		context = await loadOperationalMainCoordinatorContextFixture(
			f.config,
			f.client,
		);
		control = supervisor(context);
		await assert.rejects(
			executeOperationalScheduleRequest(context, control.session, request),
		);
		recovered = await f.reopen();
		recovery = supervisor(recovered.context, { mode: "recovery" });
		assert.equal(
			(
				await runOperationalCoordinatorRecovery(
					recovered.context,
					recovery.session,
				)
			).reconciled,
			true,
		);
		closeOperationalSupervisorSession(recovery.session);
		await recovered.client.closeAndWait();
		reopened = await f.reopen();
		retry = supervisor(reopened.context);
		assert.equal(
			(
				await executeOperationalScheduleRequest(
					reopened.context,
					retry.session,
					request,
				)
			).state,
			"completed",
		);
		assert.equal(f.calls.filter((method) => method === "reserve").length, 1);
		const db = new DatabaseSync(f.config.mainPath);
		try {
			assert.equal(
				db.prepare("SELECT COUNT(*) n FROM campaign_schedule_operations").get().n,
				1,
			);
			assert.equal(
				db.prepare("SELECT COUNT(*) n FROM campaign_schedule_audit").get().n,
				1,
			);
			assert.equal(
				db.prepare("SELECT COUNT(*) n FROM posta_freshness_log").get().n,
				1,
			);
		} finally {
			db.close();
		}
	} finally {
		for (const value of [control, recovery, retry])
			if (value) closeOperationalSupervisorSession(value.session);
		context?.close();
		for (const value of [recovered, reopened])
			if (value) {
				value.context.close();
				await value.client.closeAndWait();
			}
		await f.cleanup();
	}
});

test("durable consent result survives confirmation loss and recovery without another reserve", async () => {
	const f = await fixture({
		domain: true,
		domainApi: true,
		loseConfirmation: true,
	});
	let context, control, recovered, recovery, reopened, retry;
	const request = {
		operation: "consent.submit",
		operationId: randomUUID(),
		session: "legacy-session",
		payload: {
			contact: "c",
			purpose: "marketing",
			evidence: "proof",
			consentConfirmed: true,
		},
	};
	try {
		context = await loadOperationalMainCoordinatorContextFixture(
			f.config,
			f.client,
		);
		control = supervisor(context);
		await assert.rejects(
			executeOperationalConsentRequest(context, control.session, request),
		);
		recovered = await f.reopen();
		recovery = supervisor(recovered.context, { mode: "recovery" });
		assert.equal(
			(
				await runOperationalCoordinatorRecovery(
					recovered.context,
					recovery.session,
				)
			).reconciled,
			true,
		);
		closeOperationalSupervisorSession(recovery.session);
		await recovered.client.closeAndWait();
		reopened = await f.reopen();
		retry = supervisor(reopened.context);
		assert.equal(
			(
				await executeOperationalConsentRequest(
					reopened.context,
					retry.session,
					request,
				)
			).state,
			"completed",
		);
		assert.equal(f.calls.filter((method) => method === "reserve").length, 1);
		const db = new DatabaseSync(f.config.mainPath);
		try {
			assert.equal(
				db.prepare("SELECT COUNT(*) n FROM intake_consent_operations").get().n,
				1,
			);
			assert.equal(
				db.prepare("SELECT COUNT(*) n FROM intake_consent_audit").get().n,
				1,
			);
			assert.equal(
				db.prepare("SELECT COUNT(*) n FROM posta_freshness_log").get().n,
				1,
			);
		} finally {
			db.close();
		}
	} finally {
		for (const value of [control, recovery, retry])
			if (value) closeOperationalSupervisorSession(value.session);
		context?.close();
		for (const value of [recovered, reopened])
			if (value) {
				value.context.close();
				await value.client.closeAndWait();
			}
		await f.cleanup();
	}
});

test("CLI and normal HTTP consent routes reach private domain handler through canonical channel", async () => {
	const f = await fixture({ domain: true, domainApi: true });
	let context, supervisorChannel, pair, server, loop;
	try {
		context = await loadOperationalMainCoordinatorContextFixture(
			f.config,
			f.client,
		);
		supervisorChannel = supervisor(context);
		pair = domainChannelPair();
		loop = runOperationalDomainRequests(
			pair.coordinator,
			context,
			supervisorChannel.session,
		).catch((error) => error);
		const app = createOperationalApplication({
			channel: pair.application,
			appUrl: "http://127.0.0.1:4311",
		});
		server = app.listen(0, "127.0.0.1");
		await new Promise((resolve) => server.once("listening", resolve));
		const base = `http://127.0.0.1:${server.address().port}`;
		const http = (url, options) =>
			fetch(url, {
				...options,
				headers: { ...options.headers, origin: "http://127.0.0.1:4311" },
			});
		const id = randomUUID();
		const input = {
			session: "legacy-session",
			purpose: "marketing",
			evidence: "proof",
			consentConfirmed: true,
		};
		const completed = await runConsentCli(
			["submit", base, "c", id],
			input,
			http,
		);
		assert.equal(completed.state, "completed");
		assert.deepEqual(
			await runConsentCli(["inspect", base, "c", id], input, http),
			completed,
		);
		assert.deepEqual(
			await runConsentCli(["submit", base, "c", id], input, http),
			completed,
		);
		const tombstone = randomUUID();
		const values = await Promise.all([
			runConsentCli(["close", base, "c", tombstone], input, http),
			runConsentCli(["submit", base, "c", tombstone], input, http),
		]);
		assert.deepEqual(
			values.map((value) => value.state),
			["closed", "closed"],
		);
		assert.equal(f.calls.filter((method) => method === "reserve").length, 2);
		const malformedLogin = await fetch(`${base}/api/auth/login`, {
			method: "POST",
			headers: { "x-posta-request": "1" },
		});
		assert.equal(malformedLogin.status, 400);
		assert.deepEqual(await malformedLogin.json(), { error: "Pedido inválido." });

		const unavailableLogin = await fetch(`${base}/api/auth/login`, {
			method: "POST",
			headers: {
				"x-posta-request": "1",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				email: "owner@example.invalid",
				password: "senha-sintetica-de-teste",
			}),
		});
		assert.equal(unavailableLogin.status, 503);
		assert.deepEqual(await unavailableLogin.json(), {
			error: "Autenticação indisponível.",
		});
	} finally {
		pair?.close();
		if (loop) await loop;
		if (server) {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
		if (supervisorChannel)
			closeOperationalSupervisorSession(supervisorChannel.session);
		context?.close();
		await f.cleanup();
	}
});

test("domain authorization derives actor and tenant and permits renewed sessions without revealing foreign UUIDs", async () => {
	const f = await fixture({
		domain: true,
		domainApi: true,
		domainSeed:
			"INSERT INTO sessions VALUES('renewed-session','actor',9999999999999); INSERT INTO sessions VALUES('expired-session','actor',1); INSERT INTO users VALUES('actor2','tenant','owner@example.invalid','Other','private'); INSERT INTO sessions VALUES('other-session','actor2',9999999999999); INSERT INTO contacts VALUES('c2','tenant','other@example.invalid','subscribed',1); INSERT INTO tenants VALUES('foreign',0,'Foreign','{}'); INSERT INTO users VALUES('foreign-owner','foreign','owner@example.invalid','Foreign owner','private'); INSERT INTO sessions VALUES('foreign-session','foreign-owner',9999999999999); INSERT INTO tenants VALUES('demo',1,'Demo','{}'); INSERT INTO users VALUES('demo-owner','demo','owner@example.invalid','Demo owner','private'); INSERT INTO sessions VALUES('demo-session','demo-owner',9999999999999);",
	});
	let context, channel;
	try {
		context = await loadOperationalMainCoordinatorContextFixture(
			f.config,
			f.client,
		);
		channel = supervisor(context);
		const id = randomUUID();
		const request = {
			operation: "consent.submit",
			operationId: id,
			session: "legacy-session",
			payload: {
				contact: "c",
				purpose: "marketing",
				evidence: "proof",
				consentConfirmed: true,
			},
		};
		const completed = await executeOperationalConsentRequest(
			context,
			channel.session,
			request,
		);
		const inspect = {
			...request,
			operation: "consent.inspect",
			payload: { contact: "c" },
		};
		for (const session of ["foreign-session", "demo-session"]) {
			const callsBefore = f.calls.length;
			for (const operation of [
				"consent.submit",
				"consent.inspect",
				"consent.close",
			]) {
				await assert.rejects(
					executeOperationalConsentRequest(context, channel.session, {
						...(operation === "consent.submit" ? request : inspect),
						operation,
						session,
					}),
					{ status: 403 },
				);
			}
			assert.equal(f.calls.length, callsBefore);
		}
		assert.deepEqual(
			await executeOperationalConsentRequest(context, channel.session, {
				...inspect,
				session: "renewed-session",
			}),
			completed,
		);
		await assert.rejects(
			executeOperationalConsentRequest(context, channel.session, {
				...inspect,
				session: "expired-session",
			}),
			{ status: 401 },
		);
		await assert.rejects(
			executeOperationalConsentRequest(context, channel.session, {
				...inspect,
				session: "other-session",
			}),
			{ status: 404 },
		);
		await assert.rejects(
			executeOperationalConsentRequest(context, channel.session, {
				...inspect,
				payload: { contact: "c2" },
			}),
			{ status: 404 },
		);
		assert.equal(f.calls.filter((method) => method === "reserve").length, 1);
	} finally {
		if (channel) closeOperationalSupervisorSession(channel.session);
		context?.close();
		await f.cleanup();
	}
});

test("authenticated consent UUID is atomic, normalized and idempotent with terminal rejection and tombstone", async () => {
	const f = await fixture({ domain: true, domainApi: true });
	let context, channel;
	try {
		context = await loadOperationalMainCoordinatorContextFixture(
			f.config,
			f.client,
		);
		channel = supervisor(context);
		const operationId = randomUUID();
		const payload = {
			contact: "c",
			purpose: "marketing",
			evidence: " proof ",
			consentConfirmed: true,
		};
		const submit = (id = operationId, data = payload) =>
			executeOperationalConsentRequest(context, channel.session, {
				operation: "consent.submit",
				operationId: id,
				session: "legacy-session",
				payload: data,
			});
		const completed = await submit();
		assert.equal(completed.state, "completed");
		assert.deepEqual(
			await submit(operationId, { ...payload, evidence: "proof" }),
			completed,
		);
		await assert.rejects(
			submit(operationId, { ...payload, evidence: "different" }),
			{ status: 409 },
		);
		assert.equal(f.calls.filter((method) => method === "reserve").length, 1);
		const rejectedId = randomUUID();
		assert.equal((await submit(rejectedId)).state, "rejected");
		assert.equal((await submit(rejectedId)).state, "rejected");
		const closedId = randomUUID();
		const close = await executeOperationalConsentRequest(
			context,
			channel.session,
			{
				operation: "consent.close",
				operationId: closedId,
				session: "legacy-session",
				payload: { contact: "c" },
			},
		);
		assert.equal(close.state, "closed");
		assert.equal((await submit(closedId)).state, "closed");
		assert.equal(f.calls.filter((method) => method === "reserve").length, 3);
		const db = new DatabaseSync(f.config.mainPath);
		try {
			assert.equal(
				db.prepare("SELECT COUNT(*) n FROM intake_consent_audit").get().n,
				1,
			);
			assert.equal(
				db.prepare("SELECT COUNT(*) n FROM intake_consent_operations").get().n,
				3,
			);
			assert.equal(
				db.prepare("SELECT COUNT(*) n FROM posta_freshness_log").get().n,
				3,
			);
			assert.equal(
				db.prepare("SELECT evidence FROM intake_consent_audit").get().evidence,
				"proof",
			);
		} finally {
			db.close();
		}
	} finally {
		if (channel) closeOperationalSupervisorSession(channel.session);
		context?.close();
		await f.cleanup();
	}
});

async function fixture({
	committed = false,
	remoteState = "CONFIRMED",
	beforeResponse = () => {},
	domain = false,
	domainApi = false,
	domainSeed = "",
	scheduleApi = false,
    stagingApi = false,
    stagingContacts = 1,
    stagingSeed = () => {},
	loseConfirmation = false,
	loseBeforeConfirmation = false,
	unrelatedPrepared = false,
} = {}) {
	process.env.NODE_ENV = "production";
	process.env.AWS_LAMBDA_FUNCTION_NAME = "main-loader-test";
	const authority = await createOperationalV2AuthorityFixture();
	process.env.NODE_ENV = "test";
	process.env.POSTA_TEST_SLICE = "1";
	delete process.env.AWS_LAMBDA_FUNCTION_NAME;
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posta-main-loader-")));
	const credentialDirectory = join(root, "credentials");
	mkdirSync(credentialDirectory, { mode: 0o700 });
	chmodSync(root, 0o700);
	const mainPath = join(root, "main.sqlite"),
		pinPath = join(root, "main-anchor.sha256");
	const key = Buffer.alloc(32, 49);
	const { installationId, storeId, generationId, epochId } =
		operationalV2AuthorityFixtureIdentity;
	const identity = {
		installationId,
		storeId,
		generationId,
		epochId,
		policyVersion: "policy-v2",
	};
	const db = new DatabaseSync(mainPath);
	chmodSync(mainPath, 0o600);
	let schedule;
  if (stagingApi) {
    const now=Date.now()-180000;
    const seed=seedOperationalScheduleFixture(db,{now,contacts:stagingContacts});
    db.exec(CAMPAIGN_SCHEDULE_STAGING_SQL);
    operationalScheduleOperations.createRealScheduleIntent(operationalScheduleStore(db),{tenant:"tenant",actor:"actor",campaign:seed.campaign,...seed.request,now});
    stagingSeed(db,{now,seed});
  } else if (scheduleApi) {
    db.exec([CURRENT_SCHEMA_SQL, CONSENT_LEDGER_SCHEMA_SQL, APPROVAL_SCHEMA_SQL, CAMPAIGN_SCHEDULE_SCHEMA_SQL, SCHEDULE_OPERATIONS_SCHEMA_SQL, FRESHNESS_JOURNAL_SCHEMA.head, FRESHNESS_JOURNAL_SCHEMA.log].join(";"));
    db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run('tenant','fixture',0,JSON.stringify({company:'Empresa',address:'Rua Exemplo, 123'}));
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run('actor','tenant','owner@example.invalid','Owner','private');
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run('legacy-session','actor',9999999999999);
    db.prepare("INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)").run('c','tenant','person@example.invalid','Pessoa','Cursos','subscribed',1,'fixture',new Date().toISOString());
    const campaign={name:'Curso',status:'draft',subject:'Convite',senderName:'Empresa',senderEmail:'owner@example.invalid',replyTo:'owner@example.invalid',segment:'Cursos',blocks:[{id:'b',type:'text',content:'Texto'}]};
    db.prepare("INSERT INTO entities VALUES(?,?,?,?,?)").run('campaign','tenant','campaigns',JSON.stringify(campaign),new Date().toISOString());
    const now=Date.now();
    const args={tenant:'tenant',actor:'actor',campaign:'campaign',purpose:'Cursos',windowStart:new Date(now+60000).toISOString(),windowEnd:new Date(now+3600000).toISOString(),now};
    const store=operationalScheduleStore(db);
    const revision=createCampaignRevision(store,args);
    approveCampaignRevision(store,{...args,revision:revision.id});
    schedule={action:'create',revision:revision.id,dueAt:new Date(now+120000).toISOString(),mode:'ses'};
  } else if (domainApi) {
		db.exec(
			`CREATE TABLE users(id TEXT,tenant TEXT,email TEXT,name TEXT,password TEXT); CREATE TABLE tenants(id TEXT,demo INTEGER,name TEXT,settings TEXT); CREATE TABLE sessions(token TEXT,user TEXT,expires INTEGER); CREATE TABLE jobs(id TEXT); CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT,consent INTEGER); CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT); ${CONSENT_LEDGER_SCHEMA_SQL}; INSERT INTO tenants VALUES('tenant',0,'fixture','{}'); INSERT INTO users VALUES('actor','tenant','owner@example.invalid','Owner','private'); INSERT INTO sessions VALUES('legacy-session','actor',9999999999999); INSERT INTO contacts VALUES('c','tenant','person@example.invalid','subscribed',1); ${FRESHNESS_JOURNAL_SCHEMA.head}; ${FRESHNESS_JOURNAL_SCHEMA.log}; ${domainSeed}`,
		);
	} else if (domain)
		db.exec(
			`CREATE TABLE users(id TEXT,tenant TEXT); CREATE TABLE jobs(id TEXT); CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT); CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT,consent INTEGER); CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT); CREATE TABLE intake_subscription_epochs(tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,current INTEGER,PRIMARY KEY(tenant,contact,epoch_id,purpose_id)); CREATE UNIQUE INDEX current_purpose ON intake_subscription_epochs(tenant,contact,purpose_id) WHERE current=1; CREATE TABLE intake_consent_audit(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,actor TEXT,action TEXT,evidence TEXT,created TEXT); INSERT INTO users VALUES('actor','tenant'); INSERT INTO contacts VALUES('c','tenant','person@example.invalid','subscribed',1); ${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log}`,
		);
	else
		db.exec(
			`CREATE TABLE contacts(id TEXT); CREATE TABLE jobs(id TEXT); CREATE TABLE suppressions(id TEXT); CREATE TABLE intake_replay_applied(id TEXT); ${FRESHNESS_JOURNAL_SCHEMA.head}; ${FRESHNESS_JOURNAL_SCHEMA.log}`,
		);
	db.exec("BEGIN");
	const snapshot = computeMainCommitment({
		db,
		...identity,
		integrityKey: key,
		assertFence: () => true,
		maxRows: 1000,
		maxBytes: 100000,
	}).commitment;
	db.exec("ROLLBACK");
	const genesis = {
		position: "0",
		version: "0",
		commitment: "a".repeat(64),
		snapshot,
	};
	db.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)").run(
		genesis.position,
		genesis.version,
		genesis.commitment,
		snapshot,
	);
	let head = genesis;
	if (committed) {
		const verifier = createFreshnessJournalVerifier({
			db,
			...identity,
			integrityKey: key,
			genesis,
			maxRows: 1000,
			maxBytes: 100000,
			maxJournalEntries: 1000,
			resourceKind: "main",
			orderedSpool: false,
			assertFence: () => true,
		});
		const entry = {
			position: "1",
			version: "2",
			previousCommitment: genesis.commitment,
			operationId: "committed-operation",
			operationType: "checkpoint",
			snapshot,
		};
		const commitment = deriveFreshnessJournalEntryCommitment(verifier, entry);
		db.prepare("INSERT INTO posta_freshness_log VALUES(?,?,?,?,?,?,?)").run(
			entry.position,
			entry.version,
			entry.operationId,
			entry.operationType,
			entry.previousCommitment,
			snapshot,
			commitment,
		);
		db.prepare(
			"UPDATE posta_freshness_head SET position=?,version=?,commitment=?",
		).run(entry.position, entry.version, commitment);
		closeFreshnessJournalVerifier(verifier);
		head = { ...entry, commitment };
	}
	db.close();
	const info = statSync(mainPath, { bigint: true });
	const anchor = {
		protocol: domainApi
			? "POSTA_INTAKE_MAIN_ANCHOR_V2"
			: "POSTA_INTAKE_MAIN_ANCHOR_V1",
		...(domainApi ? { ownerEmail: "owner@example.invalid" } : {}),
		...identity,
		tenantId: "tenant",
		mainPath,
		mainDev: String(info.dev),
		mainIno: String(info.ino),
		integrityKeySha256: sha(key),
		genesis,
		maxRows: 1000,
		maxBytes: 100000,
		maxJournalEntries: 1000,
	};
	const anchorBytes = Buffer.from(JSON.stringify(anchor));
	writeFileSync(
		join(credentialDirectory, "posta-intake-main-anchor"),
		anchorBytes,
		{ mode: 0o400 },
	);
	writeFileSync(
		join(credentialDirectory, "posta-intake-main-integrity-key"),
		key,
		{ mode: 0o400 },
	);
	writeFileSync(pinPath, `${sha(anchorBytes)}\n`, { mode: 0o444 });
	const calls = [];
	let remoteOperation;
	let preparedOperation;
	let remoteHead = head;
	let phase = "CONFIRMED";
	let lost = false;
	const exchange = async (method, body) => {
		const request = captureOperationalV2AuthorityRequest(
			method,
			JSON.parse(body),
		);
		calls.push(method);
		let replyState = remoteState;
		let replyOperation;
		if (domain) {
			const probe = new DatabaseSync(mainPath);
			try {
				probe.exec("PRAGMA busy_timeout=0;BEGIN IMMEDIATE;ROLLBACK");
			} finally {
				probe.close();
			}
			if (method === "reserve") {
				assert.equal(phase, "CONFIRMED");
				assert.equal(request.payload.expectedVersion, remoteHead.version);
				remoteOperation = request.payload.operationId;
				preparedOperation = request.payload;
				phase = "PREPARED";
				replyState = "UNCERTAIN";
			} else if (method === "discoverPrepared") {
				replyState = "PREPARED";
				replyOperation = unrelatedPrepared
					? { ...preparedOperation, operationId: "unrelated-operation" }
					: preparedOperation;
			} else if (method === "confirm") {
				assert.equal(request.payload.operationId, remoteOperation);
				if (loseBeforeConfirmation && !lost) {
					lost = true;
					throw new Error("confirmation not dispatched");
				}
				remoteHead = {
					position: request.payload.position,
					version: String(BigInt(request.payload.expectedVersion) + 2n),
					commitment: request.payload.nextCommitment,
				};
				phase = "CONFIRMED";
				replyState = "UNCERTAIN";
				if (loseConfirmation && !lost) {
					lost = true;
					throw new Error("confirmation response lost");
				}
			} else if (method === "observe") replyState = phase;
			else if (method === "observeHead") {
				replyState =
					phase === "CONFIRMED" &&
					request.payload.expectedVersion === remoteHead.version &&
					request.payload.previousPosition === remoteHead.position &&
					request.payload.previousCommitment === remoteHead.commitment
						? "CONFIRMED"
						: "UNCERTAIN";
			} else throw new Error("unexpected authority call");
		} else {
			assert.equal(method, "observeHead");
			assert.deepEqual(request.payload, {
				expectedVersion: head.version,
				previousPosition: head.position,
				previousCommitment: head.commitment,
			});
		}
		beforeResponse({ mainPath, credentialDirectory });
		return Buffer.from(
			JSON.stringify(
				buildOperationalV2AuthorityResponse(method, request, body, {
					transport: "RESPONSE_RECEIVED",
					remoteState: replyState,
					...(replyOperation ? { operation: replyOperation } : {}),
					clean: false,
					admission: false,
					ack: false,
				}),
			),
		);
	};
	const channel = createOperationalV2DispatchChannelFixture({ exchange });
	const client = createOperationalV2DispatchClient({
		channel,
		bindings: authority.bindings,
		verifiedHandover: authority.verifiedHandover,
	});
	const config = {
		mainPath,
		pinPath,
		credentialDirectory,
		mainFd: openSync(mainPath, constants.O_RDWR | constants.O_NOFOLLOW),
		pinFd: openSync(pinPath, constants.O_RDONLY | constants.O_NOFOLLOW),
		uid: process.getuid(),
		gid: process.getgid(),
	};
	return {
		config,
		client,
		calls,
		async reopen() {
			process.env.NODE_ENV = "production";
			process.env.AWS_LAMBDA_FUNCTION_NAME = "main-reopen-test";
			const reopened = await createOperationalV2AuthorityFixture();
			process.env.NODE_ENV = "test";
			delete process.env.AWS_LAMBDA_FUNCTION_NAME;
			const nextClient = createOperationalV2DispatchClient({
				channel: createOperationalV2DispatchChannelFixture({ exchange }),
				bindings: reopened.bindings,
				verifiedHandover: reopened.verifiedHandover,
			});
			const nextConfig = {
				...config,
				mainFd: openSync(mainPath, constants.O_RDWR | constants.O_NOFOLLOW),
				pinFd: openSync(pinPath, constants.O_RDONLY | constants.O_NOFOLLOW),
			};
			return {
				client: nextClient,
				context: await loadOperationalMainCoordinatorContextFixture(
					nextConfig,
					nextClient,
				),
			};
		},
		schedule,
		async cleanup() {
			await client.closeAndWait();
			key.fill(0);
			rmSync(root, { recursive: true, force: true });
		},
	};
}

test("production main loader refuses callers outside the supervised role", async () => {
	await assert.rejects(
		loadOperationalMainCoordinatorContext({}),
		/unavailable/,
	);
});

for (const committed of [false, true])
	test(`main preflight authenticates ${committed ? "nonzero journal on reopen" : "genesis"} against the remote head`, async () => {
		const f = await fixture({ committed });
		try {
			const context = await loadOperationalMainCoordinatorContextFixture(
				f.config,
				f.client,
			);
			assert.equal(context.status().headPosition, committed ? "1" : "0");
			assert.equal(context.status().mainDatabaseAvailable, true);
			assert.equal(context.status().writeScopeAvailable, false);
			assert.deepEqual(Object.keys(context).sort(), ["close", "status"]);
			assert.deepEqual(f.calls, ["observeHead"]);
			context.close();
			context.close();
			assert.throws(() => context.status(), /unavailable/);
		} finally {
			await f.cleanup();
		}
	});

test("remote uncertainty permits recovery inspection but refuses consent writes", async () => {
	const f = await fixture({ remoteState: "UNCERTAIN" });
	try {
		const context = await loadOperationalMainCoordinatorContextFixture(
			f.config,
			f.client,
		);
		assert.equal(context.status().recoveryRequired, true);
		assert.equal(context.status().authorityHeadObserved, false);
		await assert.rejects(
			executeOperationalMainOperation(context, {}, "consent-grant", {
				contact: "c",
				purpose: "marketing",
				actor: "actor",
				evidence: "synthetic",
			}),
		);
		context.close();
	} finally {
		await f.cleanup();
	}
});

test("credential drift during remote observation refuses the context", async () => {
	const f = await fixture({
		beforeResponse({ credentialDirectory }) {
			const path = join(credentialDirectory, "posta-intake-main-integrity-key");
			chmodSync(path, 0o600);
			writeFileSync(path, Buffer.alloc(32, 51));
			chmodSync(path, 0o400);
		},
	});
	try {
		await assert.rejects(
			loadOperationalMainCoordinatorContextFixture(f.config, f.client),
			/unavailable/,
		);
	} finally {
		await f.cleanup();
	}
});

test("journal drift during observation refuses even a confirmed remote response", async () => {
	const f = await fixture({
		beforeResponse({ mainPath }) {
			const db = new DatabaseSync(mainPath);
			db.exec("INSERT INTO contacts VALUES('unrecorded')");
			db.close();
		},
	});
	try {
		await assert.rejects(
			loadOperationalMainCoordinatorContextFixture(f.config, f.client),
			/unavailable/,
		);
	} finally {
		await f.cleanup();
	}
});

test("a replaced administrative pin refuses before remote observation", async () => {
	const f = await fixture();
	try {
		chmodSync(f.config.pinPath, 0o644);
		writeFileSync(f.config.pinPath, `${"f".repeat(64)}\n`);
		chmodSync(f.config.pinPath, 0o444);
		await assert.rejects(
			loadOperationalMainCoordinatorContextFixture(f.config, f.client),
			/unavailable/,
		);
		assert.deepEqual(f.calls, []);
	} finally {
		await f.cleanup();
	}
});

test("copied client methods cannot provide branded main authority", async () => {
	const f = await fixture();
	try {
		await assert.rejects(
			loadOperationalMainCoordinatorContextFixture(f.config, { ...f.client }),
			/unavailable/,
		);
		assert.deepEqual(f.calls, []);
	} finally {
		await f.cleanup();
	}
});

test("loss of the dispatch client closes the owned main context", async () => {
	const f = await fixture();
	try {
		const context = await loadOperationalMainCoordinatorContextFixture(
			f.config,
			f.client,
		);
		await f.client.closeAndWait();
		assert.throws(() => context.status(), /unavailable/);
		context.close();
	} finally {
		await f.cleanup();
	}
});

test("trusted supervisor clock is branded, bounded, unavailable on UNSYNC and cannot be copied", async () => {
    const f = await fixture();
    const loaded = { context: await loadOperationalMainCoordinatorContextFixture(f.config, f.client) };
    let control;
    try {
        const normalize = (value) => ({ ...value, clock: { ...value.clock, lowerNs:value.clock.realtimeNs, upperNs:value.clock.realtimeNs } });
        control = supervisor(loaded.context, {clockReply: normalize});
        const sample = await sampleOperationalSupervisorClock(control.session, loaded.context);
        const window = { startsAt: new Date(Date.now()-60000).toISOString(), endsAt:new Date(Date.now()+60000).toISOString() };
        assert.ok(assertOperationalSupervisorClock(control.session, loaded.context, sample, window));
        assert.throws(() => assertOperationalSupervisorClock(control.session, loaded.context, {...sample}, window));
        assert.throws(() => assertOperationalSupervisorClock(control.session, loaded.context, sample,
            {startsAt: new Date(Date.now()+1000).toISOString(), endsAt:window.endsAt}));
        await sampleOperationalSupervisorClock(control.session, loaded.context);
        assert.throws(() => assertOperationalSupervisorClock(control.session, loaded.context, sample, window));
    } finally { if (control) closeOperationalSupervisorSession(control.session); loaded.context.close(); await f.cleanup(); }
});

test("QA runtime mode distinguishes V5 from V6 and rejects inconsistent diagnostic flags", async () => {
    const f = await fixture();
    const context = await loadOperationalMainCoordinatorContextFixture(f.config, f.client);
    const sessions = [];
    try {
        for (const mode of ["normal", "recovery"]) {
            const legacy = supervisor(context, {mode}); sessions.push(legacy.session);
            assert.equal((await resolveOperationalSupervisorMode(legacy.session, context)).providerDiagnosticsConfigured, false);
            const modern = supervisor(context, {mode, modeReply: v => ({...v,protocol:"POSTA_SUPERVISOR_OPERATION_SCOPE_V2",providerDiagnosticsConfigured:mode === "normal"})}); sessions.push(modern.session);
            const result = await resolveOperationalSupervisorMode(modern.session, context);
            assert.equal(result.providerDiagnosticsConfigured, mode === "normal");
            assert.equal(Object.hasOwn(result, "ready"), false);
        }
        for (const mutate of [
            v => ({...v,providerDiagnosticsConfigured:true}),
            v => ({...v,protocol:"POSTA_SUPERVISOR_OPERATION_SCOPE_V2"}),
            v => ({...v,protocol:"POSTA_SUPERVISOR_OPERATION_SCOPE_V2",providerDiagnosticsConfigured:1}),
            v => ({...v,protocol:"POSTA_SUPERVISOR_OPERATION_SCOPE_V2",providerDiagnosticsConfigured:false}),
            v => ({...v,protocol:"POSTA_SUPERVISOR_OPERATION_SCOPE_V3",providerDiagnosticsConfigured:true}),
            v => ({...v,protocol:"POSTA_SUPERVISOR_OPERATION_SCOPE_V2",mode:"recovery",recoveryRequestSha256:"d".repeat(64),providerDiagnosticsConfigured:true}),
        ]) {
            const bad = supervisor(context, {modeReply:mutate}); sessions.push(bad.session);
            await assert.rejects(resolveOperationalSupervisorMode(bad.session, context));
        }
    } finally { for (const session of sessions) closeOperationalSupervisorSession(session); context.close(); await f.cleanup(); }
});

test("QA clock refuses malformed kernel evidence and unavailable observations", async () => {
    const variants = [
        (v) => ({ ...v, available: "true" }),
        (v) => ({ ...v, clock: { ...v.clock, kernelStatus: 0x40 } }),
        (v) => ({ ...v, clock: { ...v.clock, kernelStatus: 0x1000 } }),
        (v) => ({ ...v, clock: { ...v.clock, kernelState: 5 } }),
        (v) => ({ ...v, clock: { ...v.clock, bootId: "22222222-2222-4222-8222-222222222222" } }),
        (v) => ({ ...v, clock: { ...v.clock, lowerNs: "0" } }),
        (v) => ({ ...v, clock: { ...v.clock, maxErrorNs: "-1" } }),
        (v) => ({ ...v, available: false }),
    ];
    for (const mutate of variants) {
        const f = await fixture();
        const context = await loadOperationalMainCoordinatorContextFixture(f.config, f.client);
        const control = supervisor(context, {clockReply: (value) => mutate({ ...value, clock: { ...value.clock, lowerNs: value.clock.realtimeNs, upperNs: value.clock.realtimeNs } })});
        try { await assert.rejects(sampleOperationalSupervisorClock(control.session, context)); }
        finally { closeOperationalSupervisorSession(control.session); context.close(); await f.cleanup(); }
    }
    const f = await fixture();
    const context = await loadOperationalMainCoordinatorContextFixture(f.config, f.client);
    const control = supervisor(context, {clockReply: () => ({available:false, clock:null})});
    try {
        const sample = await sampleOperationalSupervisorClock(control.session, context);
        assert.equal(sample.available, false);
        assert.throws(() => assertOperationalSupervisorClock(control.session, context, sample, {startsAt:"2020-01-01T00:00:00Z",endsAt:"2100-01-01T00:00:00Z"}));
    } finally { closeOperationalSupervisorSession(control.session); context.close(); await f.cleanup(); }
});

test("QA clock checks window after synchronous context and channel verification", async () => {
    const f = await fixture();
    const context = await loadOperationalMainCoordinatorContextFixture(f.config, f.client);
    let delayPoll = false;
    const control = supervisor(context, {
        clockReply: (value) => ({...value, clock:{...value.clock,lowerNs:value.clock.realtimeNs,upperNs:value.clock.realtimeNs}}),
        pollHook() { if (delayPoll) { const end = performance.now()+25; while (performance.now()<end) {} } },
    });
    try {
        const sample = await sampleOperationalSupervisorClock(control.session, context);
        const window = {startsAt:new Date(Date.now()-60000).toISOString(),endsAt:new Date(Date.now()+5).toISOString()};
        delayPoll = true;
        assert.throws(() => assertOperationalSupervisorClock(control.session, context, sample, window));
    } finally { closeOperationalSupervisorSession(control.session); context.close(); await f.cleanup(); }
});

function supervisor(
	context,
	{
		revoke = false,
		failEnd = false,
		mode = "normal",
		modeReply = (value) => value,
        clockReply = (value) => value,
        pollHook = () => {},
	} = {},
) {
	const identity = assertOperationalMainCoordinatorContext(context);
	const frames = [];
	let ended = false;
	const session = createOperationalSupervisorSessionFixture({
		invocationId: "1".repeat(32),
		bootId: "11111111-1111-4111-8111-111111111111",
		close() {},
		poll() {
            pollHook();
			if (revoke && frames.length) throw new Error("revoked");
		},
		async exchange(request) {
			if (request.op !== "mode") frames.push(request);
			const realtimeNs = String(BigInt(Date.now()) * 1000000n);
			let response;
			if (["begin", "mode", "clock"].includes(request.op))
				response = {
					...request,
					...(request.op === "mode"
						? {
								mode,
								recoveryRequestSha256:
									mode === "recovery" ? "5".repeat(64) : null,
							}
                        : request.op === "clock" ? clockReply({ available:true, clock: {
                            source:"linux-adjtimex",bootId:"11111111-1111-4111-8111-111111111111",kernelState:0,kernelStatus:0,
                            realtimeNs,monotonicNs:String(process.hrtime.bigint()),maxErrorNs:"0",
                            lowerNs:realtimeNs,upperNs:realtimeNs,
                        } })
                        : { scopeId: "3".repeat(64), ...(["schedule-stage","schedule-publish"].includes(request.operationKind) ? {clock:clockReply({clock: (()=>{const real=String(BigInt(Date.now())*1000000n);return {source:"linux-adjtimex",bootId:"11111111-1111-4111-8111-111111111111",kernelState:0,kernelStatus:0,realtimeNs:real,monotonicNs:String(process.hrtime.bigint()),maxErrorNs:"1000000",lowerNs:String(BigInt(real)-1000000n),upperNs:String(BigInt(real)+1000000n)};})()}).clock}: {}) }),
					identity: {
						localGeneration: "22222222-2222-4222-8222-222222222222",
						bootId: "11111111-1111-4111-8111-111111111111",
						supervisorInvocationId: "2".repeat(32),
						coordinatorInvocationId: "1".repeat(32),
						releaseSha256: "4".repeat(64),
						...Object.fromEntries(
							[
								"installationId",
								"generationId",
								"epochId",
								"storeId",
								"mainDev",
								"mainIno",
							].map((key) => [key, identity[key]]),
						),
					},
				};
			else {
				if (failEnd) throw new Error("end lost");
				response = { ...request, ended: true };
				ended = true;
			}
			if (request.op === "mode") response = modeReply(response);
			const canonical = (value) =>
				value && typeof value === "object"
					? Object.fromEntries(
							Object.keys(value)
								.sort()
								.map((key) => [key, canonical(value[key])]),
						)
					: value;
			return Buffer.from(JSON.stringify(canonical(response)) + "\n");
		},
	});
	return { session, frames, ended: () => ended };
}
test("main loader rejects duplicate ownership without closing the first context", async () => {
	const f = await fixture();
	const first = await loadOperationalMainCoordinatorContextFixture(
		f.config,
		f.client,
	);
	try {
		await assert.rejects(() =>
			loadOperationalMainCoordinatorContextFixture(f.config, f.client),
		);
		assert.equal(first.status().mainDatabaseAvailable, true);
	} finally {
		first.close();
		await f.cleanup();
	}
});
test("read-only systemd credential directory mode is accepted", async () => {
	const f = await fixture();
	chmodSync(f.config.credentialDirectory, 0o500);
	try {
		const context = await loadOperationalMainCoordinatorContextFixture(
			f.config,
			f.client,
		);
		assert.equal(context.status().mainDatabaseAvailable, true);
		context.close();
	} finally {
		chmodSync(f.config.credentialDirectory, 0o700);
		await f.cleanup();
	}
});
for (const mode of ["confirmed", "revoked", "end-lost", "confirm-lost"])
	test(`supervised main consent commit ${mode}`, async () => {
		const f = await fixture({
			domain: true,
			loseConfirmation: mode === "confirm-lost",
		});
		const context = await loadOperationalMainCoordinatorContextFixture(
			f.config,
			f.client,
		);
		const control = supervisor(context, {
			revoke: mode === "revoked",
			failEnd: mode === "end-lost",
		});
		try {
			const run = () =>
				executeOperationalMainOperation(
					context,
					control.session,
					"consent-grant",
					{
						contact: "c",
						purpose: "marketing",
						actor: "actor",
						evidence: "synthetic authorization",
					},
				);
			if (mode === "confirmed") {
				assert.equal((await run()).confirmed, true);
				assert.equal(control.ended(), true);
				assert.equal(context.status().headPosition, "1");
			} else await assert.rejects(run);
			const db = new DatabaseSync(f.config.mainPath);
			try {
				const expected = mode === "revoked" ? 0 : 1;
				assert.equal(
					db.prepare("SELECT count(*) n FROM intake_subscription_epochs").get()
						.n,
					expected,
				);
				assert.equal(
					db.prepare("SELECT count(*) n FROM intake_consent_audit").get().n,
					expected,
				);
				assert.equal(
					db.prepare("SELECT count(*) n FROM posta_freshness_log").get().n,
					expected,
				);
				if (expected)
					assert.equal(
						db.prepare("SELECT operation_id FROM posta_freshness_log").get()
							.operation_id,
						control.frames[0].operationId,
					);
			} finally {
				db.close();
			}
		} finally {
			closeOperationalSupervisorSession(control.session);
			context.close();
			await f.cleanup();
		}
	});

for (const beforeConfirm of [false, true])
	test(`main recovery after ${beforeConfirm ? "commit before confirmation" : "lost confirmed response"} never repeats the mutation`, async () => {
		const f = await fixture({
			domain: true,
			loseConfirmation: !beforeConfirm,
			loseBeforeConfirmation: beforeConfirm,
		});
		const context = await loadOperationalMainCoordinatorContextFixture(
			f.config,
			f.client,
		);
		const control = supervisor(context);
		let reopened, recovery;
		try {
			await assert.rejects(
				executeOperationalMainOperation(
					context,
					control.session,
					"consent-grant",
					{
						contact: "c",
						purpose: "marketing",
						actor: "actor",
						evidence: "synthetic",
					},
				),
			);
			reopened = await f.reopen();
			assert.equal(reopened.context.status().recoveryRequired, beforeConfirm);
			recovery = supervisor(reopened.context);
			if (beforeConfirm)
				await assert.rejects(
					executeOperationalMainOperation(
						reopened.context,
						recovery.session,
						"consent-grant",
						{
							contact: "c",
							purpose: "marketing",
							actor: "actor",
							evidence: "synthetic",
						},
					),
				);
			const result = await executeOperationalMainOperation(
				reopened.context,
				recovery.session,
				"reconcile-committed",
				{},
			);
			assert.equal(result.reconciled, true);
			const db = new DatabaseSync(f.config.mainPath);
			try {
				assert.equal(
					db.prepare("SELECT count(*) n FROM intake_consent_audit").get().n,
					1,
				);
				assert.equal(
					db.prepare("SELECT count(*) n FROM posta_freshness_log").get().n,
					1,
				);
			} finally {
				db.close();
			}
			assert.equal(f.calls.filter((x) => x === "reserve").length, 1);
		} finally {
			closeOperationalSupervisorSession(control.session);
			context.close();
			if (recovery) closeOperationalSupervisorSession(recovery.session);
			if (reopened) {
				reopened.context.close();
				await reopened.client.closeAndWait();
			}
			await f.cleanup();
		}
	});

function schedulerDiagnostic(context, remaining=1000) {
  const identity=assertOperationalMainCoordinatorContext(context),uuid="11111111-1111-4111-8111-111111111111";
  const config={protocol:"POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V1",installationId:identity.installationId,generationId:identity.generationId,epochId:identity.epochId,tenantId:identity.tenantId,sender:"owner@example.invalid",region:"us-east-2",accountId:"123456789012",roleArn:"arn:aws:iam::123456789012:role/ReadOnlyPosta",identity:"example.invalid",configurationSet:"posta-marketing",topicArn:"arn:aws:sns:us-east-2:123456789012:posta",subscriptionArn:`arn:aws:sns:us-east-2:123456789012:posta:${uuid}`,appUrl:"https://posta.example.invalid",ownerEmail:"owner@example.invalid",sendEnabled:true,providerMode:"ses"};
  let request;
  const channel=createProviderDiagnosticsChannelFixture({role:"coordinator",config,async write(value){request=value;},async read(){return {...request,diagnostic:{configuration:providerDiagnosticBinding(config),checkedAt:new Date().toISOString(),ready:true,remaining,maxSendRate:1,reason:"observed"}};},close(){}});
  return {config,channel};
}
test("automatic laboratory scheduler commits staged batch and publication through clock scope and authority",async()=>{
 const f=await fixture({domain:true,domainApi:true,stagingApi:true});let context,control,provider;
 try {
  context=await loadOperationalMainCoordinatorContextFixture(f.config,f.client);
  control=supervisor(context,{modeReply:value=>({...value,protocol:"POSTA_SUPERVISOR_OPERATION_SCOPE_V2",providerDiagnosticsConfigured:true})});
  provider=schedulerDiagnostic(context);
  const stage=await executeOperationalScheduleTick(context,control.session,provider.channel,provider.config);
  assert.equal(stage.state,"schedule-stage");
  const read=new DatabaseSync(f.config.mainPath,{readOnly:true});try{
   assert.equal(read.prepare("SELECT count(*) n FROM posta_visible_jobs").get().n,0);
   assert.equal(read.prepare("SELECT count(*) n FROM jobs").get().n,1);
   const published=await executeOperationalScheduleTick(context,control.session,provider.channel,provider.config);
   assert.equal(published.state,"schedule-publish");
   assert.equal(read.prepare("SELECT count(*) n FROM posta_visible_jobs").get().n,1);
   assert.equal(read.prepare("SELECT count(*) n FROM campaign_schedule_materializations").get().n,1);
   assert.equal((await executeOperationalScheduleTick(context,control.session,provider.channel,provider.config)).state,"idle");
   assert.equal(f.calls.filter(x=>x==="reserve").length,2);
   assert.equal(context.status().headPosition,"2");
  }finally{read.close();}
 }finally{if(provider)closeProviderDiagnosticsChannel(provider.channel);if(control)closeOperationalSupervisorSession(control.session);context?.close();await f.cleanup();}
});

test("automatic scheduler refuses unavailable clock and malformed temporal grant before reserve",async()=>{
 for(const invalidGrant of [false,true]) {
  const f=await fixture({domain:true,domainApi:true,stagingApi:true});let context,control,provider;
  try {
   context=await loadOperationalMainCoordinatorContextFixture(f.config,f.client);
   control=supervisor(context,{modeReply:value=>({...value,protocol:"POSTA_SUPERVISOR_OPERATION_SCOPE_V2",providerDiagnosticsConfigured:true}),clockReply:value=>value.available!==undefined ? (invalidGrant?value:{available:false,clock:null}) : {...value,clock:{...value.clock,kernelStatus:64}}});
   provider=schedulerDiagnostic(context);
   const result=executeOperationalScheduleTick(context,control.session,provider.channel,provider.config);
   if(invalidGrant)await assert.rejects(result);else assert.equal((await result).state,"clock-unavailable");
   assert.equal(f.calls.filter(x=>x==="reserve").length,0);
   const read=new DatabaseSync(f.config.mainPath,{readOnly:true});try{assert.equal(read.prepare("SELECT count(*) n FROM jobs").get().n,0);}finally{read.close();}
  }finally{if(provider)closeProviderDiagnosticsChannel(provider.channel);if(control)closeOperationalSupervisorSession(control.session);context?.close();await f.cleanup();}
 }
});

test("periodic coordinator loop publishes a due intention without an HTTP materialize command",async()=>{
 const f=await fixture({domain:true,domainApi:true,stagingApi:true});let context,control,provider,pair,loop;
 try {
  context=await loadOperationalMainCoordinatorContextFixture(f.config,f.client);
  control=supervisor(context,{modeReply:value=>({...value,protocol:"POSTA_SUPERVISOR_OPERATION_SCOPE_V2",providerDiagnosticsConfigured:true})});
  provider=schedulerDiagnostic(context);pair=domainChannelPair();
  loop=runOperationalDomainRequests(pair.coordinator,context,control.session,provider).catch(error=>error);
  const deadline=Date.now()+8000;
  while(context.status().headPosition!=="2" && Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(context.status().headPosition,"2");
  const read=new DatabaseSync(f.config.mainPath,{readOnly:true});try{assert.equal(read.prepare("SELECT count(*) n FROM posta_visible_jobs").get().n,1);}finally{read.close();}
 }finally{pair?.close();if(loop)await loop;if(provider)closeProviderDiagnosticsChannel(provider.channel);if(control)closeOperationalSupervisorSession(control.session);context?.close();await f.cleanup();}
});

test("lost staging confirmation reopens only for causal recovery and never repeats its batch",async()=>{
 const f=await fixture({domain:true,domainApi:true,stagingApi:true,loseConfirmation:true});let context,control,provider,reopened,recovery;
 try {
  context=await loadOperationalMainCoordinatorContextFixture(f.config,f.client);
  control=supervisor(context,{modeReply:value=>({...value,protocol:"POSTA_SUPERVISOR_OPERATION_SCOPE_V2",providerDiagnosticsConfigured:true})});
  provider=schedulerDiagnostic(context);
  await assert.rejects(executeOperationalScheduleTick(context,control.session,provider.channel,provider.config));
  reopened=await f.reopen();recovery=supervisor(reopened.context,{mode:"recovery"});
  const result=await runOperationalCoordinatorRecovery(reopened.context,recovery.session);
  assert.equal(result.reconciled,true);
  assert.equal(f.calls.filter(x=>x==="reserve").length,1);
  const read=new DatabaseSync(f.config.mainPath,{readOnly:true});try{
   assert.equal(read.prepare("SELECT count(*) n FROM jobs").get().n,1);
   assert.equal(read.prepare("SELECT count(*) n FROM posta_visible_jobs").get().n,0);
   assert.equal(read.prepare("SELECT count(*) n FROM posta_freshness_log").get().n,1);
  }finally{read.close();}
 }finally{if(recovery)closeOperationalSupervisorSession(recovery.session);reopened?.context.close();await reopened?.client.closeAndWait();if(provider)closeProviderDiagnosticsChannel(provider.channel);if(control)closeOperationalSupervisorSession(control.session);context?.close();await f.cleanup();}
});


test("automatic scheduler refuses insufficient quota before reserving or preparing jobs",async()=>{
 const f=await fixture({domain:true,domainApi:true,stagingApi:true,stagingContacts:2});let context,control,provider;
 try {
  context=await loadOperationalMainCoordinatorContextFixture(f.config,f.client);
  control=supervisor(context,{modeReply:value=>({...value,protocol:"POSTA_SUPERVISOR_OPERATION_SCOPE_V2",providerDiagnosticsConfigured:true})});
  provider=schedulerDiagnostic(context,1);
  assert.deepEqual(await executeOperationalScheduleTick(context,control.session,provider.channel,provider.config),{state:"preflight-blocked",reason:"quota_unavailable"});
  assert.equal(f.calls.filter(x=>x==="reserve").length,0);
  assert.equal(context.status().headPosition,"0");
 }finally{if(provider)closeProviderDiagnosticsChannel(provider.channel);if(control)closeOperationalSupervisorSession(control.session);context?.close();await f.cleanup();}
});

test("QA concurrent automatic ticks cannot release another tick's admission lock",async()=>{
 const f=await fixture({domain:true,domainApi:true,stagingApi:true});let context,control,provider,pending,release;
 try{
  context=await loadOperationalMainCoordinatorContextFixture(f.config,f.client);
  control=supervisor(context,{modeReply:value=>({...value,protocol:"POSTA_SUPERVISOR_OPERATION_SCOPE_V2",providerDiagnosticsConfigured:true})});
  await resolveOperationalSupervisorMode(control.session,context);
  provider=schedulerDiagnostic(context);closeProviderDiagnosticsChannel(provider.channel);
  let request;const held=new Promise(resolve=>{release=resolve;});
  provider.channel=createProviderDiagnosticsChannelFixture({role:"coordinator",config:provider.config,async write(value){request=value;},async read(){await held;return {...request,diagnostic:{configuration:providerDiagnosticBinding(provider.config),checkedAt:new Date().toISOString(),ready:true,remaining:1000,maxSendRate:1,reason:"observed"}};},close(){}});
  pending=executeOperationalScheduleTick(context,control.session,provider.channel,provider.config);
  await assert.rejects(executeOperationalScheduleTick(context,control.session,provider.channel,provider.config));
  await assert.rejects(executeOperationalScheduleRequest(context,control.session,{operation:"schedule.inspect",operationId:"11111111-1111-4111-8111-111111111111",session:"fixture-session",payload:{campaign:"campaign"}}),error=>error.status===503);
  release();assert.equal((await pending).state,"schedule-stage");pending=null;
 }finally{release?.();if(pending)await pending.catch(()=>{});if(provider)closeProviderDiagnosticsChannel(provider.channel);if(control)closeOperationalSupervisorSession(control.session);context?.close();await f.cleanup();}
});

test("QA lost end response after automatic batch preserves one commit and reopens for reconciliation",async()=>{
 const f=await fixture({domain:true,domainApi:true,stagingApi:true});let context,control,provider,reopened,recovery;
 try{
  context=await loadOperationalMainCoordinatorContextFixture(f.config,f.client);
  control=supervisor(context,{failEnd:true,modeReply:value=>({...value,protocol:"POSTA_SUPERVISOR_OPERATION_SCOPE_V2",providerDiagnosticsConfigured:true})});provider=schedulerDiagnostic(context);
  await assert.rejects(executeOperationalScheduleTick(context,control.session,provider.channel,provider.config));
  assert.equal(f.calls.filter(x=>x==="reserve").length,1);assert.equal(f.calls.filter(x=>x==="confirm").length,1);
  reopened=await f.reopen();recovery=supervisor(reopened.context,{mode:"recovery"});
  assert.equal((await runOperationalCoordinatorRecovery(reopened.context,recovery.session)).reconciled,true);
  assert.equal(f.calls.filter(x=>x==="reserve").length,1);
  const read=new DatabaseSync(f.config.mainPath,{readOnly:true});try{assert.equal(read.prepare("SELECT count(*) n FROM jobs").get().n,1);assert.equal(read.prepare("SELECT count(*) n FROM posta_visible_jobs").get().n,0);assert.equal(read.prepare("SELECT count(*) n FROM posta_freshness_log").get().n,1);}finally{read.close();}
 }finally{if(recovery)closeOperationalSupervisorSession(recovery.session);reopened?.context.close();await reopened?.client.closeAndWait();if(provider)closeProviderDiagnosticsChannel(provider.channel);if(control)closeOperationalSupervisorSession(control.session);context?.close();await f.cleanup();}
});

test("QA scheduler skips an earlier expired intention and progresses the next valid campaign",async()=>{
 const f=await fixture({domain:true,domainApi:true,stagingApi:true,stagingSeed(db,{now}){
  const old=now-7200000;const campaign=JSON.parse(db.prepare("SELECT data FROM entities WHERE id='campaign'").get().data);
  db.prepare('INSERT INTO entities VALUES(?,?,?,?,?)').run('expired-campaign','tenant','campaigns',JSON.stringify(campaign),new Date(old).toISOString());
  const store=operationalScheduleStore(db),args={tenant:'tenant',actor:'actor',campaign:'expired-campaign',purpose:'Cursos',windowStart:new Date(old+60000).toISOString(),windowEnd:new Date(old+3600000).toISOString(),now:old};
  const revision=createCampaignRevision(store,args);approveCampaignRevision(store,{...args,revision:revision.id});
  operationalScheduleOperations.createRealScheduleIntent(store,{tenant:'tenant',actor:'actor',campaign:'expired-campaign',revision:revision.id,dueAt:new Date(old+120000).toISOString(),mode:'ses',now:old});
 }});let context,control,provider;
 try{
  context=await loadOperationalMainCoordinatorContextFixture(f.config,f.client);control=supervisor(context,{modeReply:value=>({...value,protocol:"POSTA_SUPERVISOR_OPERATION_SCOPE_V2",providerDiagnosticsConfigured:true})});provider=schedulerDiagnostic(context);
  assert.equal((await executeOperationalScheduleTick(context,control.session,provider.channel,provider.config)).state,'schedule-stage');
  assert.equal((await executeOperationalScheduleTick(context,control.session,provider.channel,provider.config)).state,'schedule-publish');
  const read=new DatabaseSync(f.config.mainPath,{readOnly:true});try{
   assert.equal(read.prepare("SELECT count(*) n FROM jobs WHERE campaign='campaign'").get().n,1);
   assert.equal(read.prepare("SELECT count(*) n FROM jobs WHERE campaign='expired-campaign'").get().n,0);
   assert.equal(read.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n,1);
  }finally{read.close();}
  assert.equal(f.calls.filter(x=>x==='reserve').length,2);
 }finally{if(provider)closeProviderDiagnosticsChannel(provider.channel);if(control)closeOperationalSupervisorSession(control.session);context?.close();await f.cleanup();}
});

test('V7 ingress mode is exact, authenticated and absent from legacy mode results', async () => {
  const f=await fixture();const context=await loadOperationalMainCoordinatorContextFixture(f.config,f.client);const sessions=[];
  try {
    for(const mode of ['normal','recovery']){
      const control=supervisor(context,{mode,modeReply:v=>({...v,protocol:'POSTA_SUPERVISOR_OPERATION_SCOPE_V3',providerDiagnosticsConfigured:mode==='normal',ingressConfigured:mode==='normal'})});sessions.push(control.session);
      const result=await resolveOperationalSupervisorMode(control.session,context);
      assert.equal(result.ingressConfigured,mode==='normal');
      assert.deepEqual(await resolveOperationalSupervisorMode(control.session,context),result);
    }
    for(const modeReply of [
      v=>({...v,protocol:'POSTA_SUPERVISOR_OPERATION_SCOPE_V2',providerDiagnosticsConfigured:true,ingressConfigured:true}),
      v=>({...v,protocol:'POSTA_SUPERVISOR_OPERATION_SCOPE_V3',providerDiagnosticsConfigured:true,ingressConfigured:false}),
      v=>({...v,protocol:'POSTA_SUPERVISOR_OPERATION_SCOPE_V3',providerDiagnosticsConfigured:true,ingressConfigured:1}),
      v=>({...v,protocol:'POSTA_SUPERVISOR_OPERATION_SCOPE_V3',ingressConfigured:true}),
      v=>({...v,protocol:'POSTA_SUPERVISOR_OPERATION_SCOPE_V3',providerDiagnosticsConfigured:true,ingressConfigured:true,ack:true}),
    ]){const control=supervisor(context,{modeReply});sessions.push(control.session);await assert.rejects(resolveOperationalSupervisorMode(control.session,context));}
    const legacy=supervisor(context);sessions.push(legacy.session);
    assert.equal(Object.hasOwn(await resolveOperationalSupervisorMode(legacy.session,context),'ingressConfigured'),false);
  } finally{for(const session of sessions)closeOperationalSupervisorSession(session);context.close();await f.cleanup();}
});

test('V8 certificate mode binds original FD6 session and refuses downgrade or recovery fetch', async () => {
  const {operationalSupervisorCertificateSession}=await import('../server/intake/operational-supervisor-scope.mjs');
  const f=await fixture();const context=await loadOperationalMainCoordinatorContextFixture(f.config,f.client);const sessions=[];
  const reply=(v,mode='normal')=>({...v,protocol:'POSTA_SUPERVISOR_OPERATION_SCOPE_V4',providerDiagnosticsConfigured:mode==='normal',ingressConfigured:mode==='normal',certificateConfigured:mode==='normal'});
  try {
    const control=supervisor(context,{modeReply:reply});sessions.push(control.session);
    const mode=await resolveOperationalSupervisorMode(control.session,context);
    assert.equal(mode.certificateConfigured,true);
    assert.deepEqual(await resolveOperationalSupervisorMode(control.session,context),mode);
    const binding=operationalSupervisorCertificateSession(control.session,context);
    assert.deepEqual(Object.keys(binding).sort(),['bootId','localGeneration','supervisorInvocationId']);
    assert.equal(Object.isFrozen(binding),true);
    assert.throws(()=>operationalSupervisorCertificateSession({...control.session},context));
    assert.throws(()=>operationalSupervisorCertificateSession(control.session,{}));
    for(const modeReply of [v=>({...reply(v),certificateConfigured:false}),v=>({...reply(v),certificateConfigured:1}),v=>({...reply(v),ingressConfigured:false}),v=>({...reply(v),protocol:'POSTA_SUPERVISOR_OPERATION_SCOPE_V3'}),v=>({...reply(v),ack:true})]){
      const bad=supervisor(context,{modeReply});sessions.push(bad.session);await assert.rejects(resolveOperationalSupervisorMode(bad.session,context));
    }
    const recovery=supervisor(context,{mode:'recovery',modeReply:v=>reply(v,'recovery')});sessions.push(recovery.session);
    assert.equal((await resolveOperationalSupervisorMode(recovery.session,context)).certificateConfigured,false);
    assert.throws(()=>operationalSupervisorCertificateSession(recovery.session,context));
    const legacy=supervisor(context);sessions.push(legacy.session);
    assert.equal(Object.hasOwn(await resolveOperationalSupervisorMode(legacy.session,context),'certificateConfigured'),false);
    assert.throws(()=>operationalSupervisorCertificateSession(legacy.session,context));
  } finally{for(const session of sessions)closeOperationalSupervisorSession(session);context.close();await f.cleanup();}
});

test("owner-test identity and grants require the original live normal session and a private decision", async () => {
	const { beginOperationalSupervisorScope, operationalOwnerTestIdentity } =
		await import("../server/intake/operational-supervisor-scope.mjs");
	const f = await fixture();
	const context = await loadOperationalMainCoordinatorContextFixture(f.config, f.client);
	let revoked = false;
	const normal = supervisor(context, { pollHook() { if (revoked) throw new Error("revoked"); } });
	const recovery = supervisor(context, { mode: "recovery" });
	try {
		await resolveOperationalSupervisorMode(normal.session, context);
		await resolveOperationalSupervisorMode(recovery.session, context);
		const identity = operationalOwnerTestIdentity(normal.session, context);
		assert.ok(Object.isFrozen(identity));
		assert.deepEqual(identity, {
			bootId: "11111111-1111-4111-8111-111111111111",
			coordinatorInvocationId: "1".repeat(32),
			localGeneration: "22222222-2222-4222-8222-222222222222",
		});
		assert.throws(() => operationalOwnerTestIdentity({ ...normal.session }, context));
		for (const kind of ["owner-test-prepare", "owner-test-finish"]) {
			for (const decision of [undefined, { operationId: "a".repeat(64) }]) {
				await assert.rejects(beginOperationalSupervisorScope(normal.session, context, kind, decision));
				await assert.rejects(beginOperationalSupervisorScope(recovery.session, context, kind, decision));
			}
		}
		assert.deepEqual(normal.frames, []);
		assert.deepEqual(recovery.frames, []);
		assert.throws(() => operationalOwnerTestIdentity(recovery.session, context));
		assert.deepEqual(operationalOwnerTestIdentity(normal.session, context), identity);
		revoked = true;
		assert.throws(() => operationalOwnerTestIdentity(normal.session, context));
		revoked = false;
		assert.throws(() => operationalOwnerTestIdentity(normal.session, context));
	} finally {
		closeOperationalSupervisorSession(normal.session);
		closeOperationalSupervisorSession(recovery.session);
		context.close();
		await f.cleanup();
	}
});
