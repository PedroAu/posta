import { assertOperationalV2UnifiedWitnessBindings } from "../server/intake/operational-v2-unified-witness-bindings.mjs";
import {
	createOperationalV2DispatchChannelFixture,
	createOperationalV2DispatchClient,
} from "../server/intake/operational-v2-dispatch-client.mjs";
import {
	deriveOperationalV2AuthorityIdentity,
	buildOperationalV2AuthorityRequest,
	captureOperationalV2AuthorityRequest,
	buildOperationalV2AuthorityResponse,
} from "../server/intake/operational-v2-authority-protocol.mjs";
import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { createHash, sign } from "node:crypto";
import {
	chmodSync,
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOperationalV2AuthorityFixture } from "./helpers/operational-v2-authority-fixture.mjs";
import {
	artifactNames,
	createOperationalV2CoordinatorArtifactMaterial,
} from "./helpers/operational-v2-coordinator-artifact-material.mjs";
import { loadOperationalV2CoordinatorArtifactsFixture } from "../server/intake/operational-v2-coordinator-artifact-loader-engine.mjs";
import { createOperationalV2WitnessChannelFixture } from "../server/intake/operational-v2-witness-channel.mjs";
import {
	createOperationalV2CoordinatorWitnessSessionFixture,
	loadOperationalV2CoordinatorWitnessSession,
} from "../server/intake/operational-v2-coordinator-witness-session.mjs";
import { witnessRequestForObservation } from "../server/intake/operational-v2-witness-channel-protocol.mjs";
import { administrativeWitnessObservationBytes } from "../server/intake/administrative-witness-admin-command.mjs";
import { serializeAdministrativeWitnessState } from "../server/intake/experimental-administrative-witness-sqlite.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const saved = Object.fromEntries(
	["NODE_ENV", "POSTA_TEST_SLICE", "AWS_LAMBDA_FUNCTION_NAME"].map((k) => [
		k,
		process.env[k],
	]),
);
let fixture;
let artifacts;
let root;
let directory;
let pinFd;
before(async () => {
	process.env.NODE_ENV = "production";
	process.env.AWS_LAMBDA_FUNCTION_NAME = "coordinator-witness-fixture";
	fixture = await createOperationalV2AuthorityFixture();
	process.env.NODE_ENV = "test";
	process.env.POSTA_TEST_SLICE = "1";
	delete process.env.AWS_LAMBDA_FUNCTION_NAME;
	root = realpathSync(mkdtempSync(join(tmpdir(), "posta-witness-session-")));
	directory = join(root, "credentials");
	mkdirSync(directory, { mode: 0o700 });
	const material = createOperationalV2CoordinatorArtifactMaterial(fixture);
	for (const [key, suffix] of Object.entries(artifactNames)) {
		const bytes = material.artifacts[key];
		material.anchor[`${key}Sha256`] = hash(bytes);
		writeFileSync(join(directory, `posta-authority-v2-${suffix}`), bytes, {
			mode: 0o400,
		});
	}
	const anchorBytes = Buffer.from(JSON.stringify(material.anchor));
	writeFileSync(
		join(directory, "posta-authority-v2-anchor.json"),
		anchorBytes,
		{ mode: 0o400 },
	);
	const pinPath = join(root, "pin");
	writeFileSync(pinPath, `${hash(anchorBytes)}\n`, { mode: 0o444 });
	chmodSync(directory, 0o500);
	pinFd = openSync(pinPath, "r");
	artifacts = loadOperationalV2CoordinatorArtifactsFixture({
		directory,
		pinFd,
		uid: process.getuid(),
		gid: process.getgid(),
	});
});
after(() => {
	if (pinFd !== undefined) closeSync(pinFd);
	if (directory) chmodSync(directory, 0o700);
	if (root) rmSync(root, { recursive: true, force: true });
	for (const [k, v] of Object.entries(saved))
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
});
function session(mutate = async (value) => value) {
	const requests = [];
	let closes = 0;
	const channel = createOperationalV2WitnessChannelFixture({
		async exchange(request) {
			requests.push(request);
			const body = await (
				await fixture.observerFetch(
					fixture.environment[`${request.kind}WitnessEndpoint`],
					{ body: JSON.stringify(witnessRequestForObservation(request)) },
				)
			).json();
			const signedObservation = await mutate(body, request, requests.length);
			return Buffer.from(
				JSON.stringify({
					protocol: request.protocol,
					id: request.id,
					op: request.op,
					kind: request.kind,
					signedObservation,
				}),
			);
		},
		async close() {
			closes++;
		},
	});
	return {
		value: createOperationalV2CoordinatorWitnessSessionFixture(
			artifacts,
			channel,
		),
		requests,
		closes: () => closes,
	};
}
function resign(envelope, kind) {
	envelope.observation.head.stateSha256 = hash(
		Buffer.from(
			serializeAdministrativeWitnessState(envelope.observation.state),
		),
	);
	envelope.signature = sign(
		null,
		administrativeWitnessObservationBytes(envelope.observation),
		fixture.witnessKeys[kind].privateKey,
	).toString("base64url");
	return envelope;
}
test("production loader cannot be injected or run in a test role", () => {
	assert.throws(() => loadOperationalV2CoordinatorWitnessSession());
	assert.throws(() =>
		loadOperationalV2CoordinatorWitnessSession({ artifacts }),
	);
	const previous = process.env.NODE_ENV;
	process.env.NODE_ENV = "production";
	try {
		assert.throws(() =>
			createOperationalV2CoordinatorWitnessSessionFixture(artifacts, {}),
		);
	} finally {
		process.env.NODE_ENV = previous;
	}
});
test("fixed signed artifacts and two fresh witness pairs verify without opening authority", async () => {
	const f = session();
	try {
		const first = await f.value.observe();
		const second = await f.value.observe();
		assert.equal(first.main.state.winner, "PENDING");
		assert.equal(second.dlq.state.winner, "PENDING");
		assert.deepEqual(
			f.requests.map((r) => r.minimumWitnessVersion),
			["0", "0", "3", "3"],
		);
		assert.equal(new Set(f.requests.map((r) => r.challenge)).size, 4);
		assert.equal(f.value.status().witnessPairObserved, true);
		for (const key of [
			"authorityCurrent",
			"production",
			"clean",
			"admission",
			"ack",
			"deletePermitted",
			"send",
			"productionReady",
		])
			assert.equal(second[key], false);
	} finally {
		await f.value.close();
	}
	assert.equal(f.closes(), 1);
	await assert.rejects(() => f.value.observe());
});
test("bad second signature closes both-witness startup without partial pair or retry", async () => {
	const f = session(async (body, req) =>
		req.kind === "dlq"
			? { ...body, signature: Buffer.alloc(64).toString("base64url") }
			: body,
	);
	await assert.rejects(() => f.value.observe());
	assert.equal(f.value.status().witnessPairObserved, false);
	assert.equal(f.value.status().uncertain, true);
	assert.equal(f.closes(), 1);
	await assert.rejects(() => f.value.observe());
	assert.equal(f.requests.length, 2);
});
test("replayed observation with a stale challenge fails despite a valid signature", async () => {
	let cached;
	const f = session(async (body, req) => {
		if (req.kind === "main") {
			if (cached) return cached;
			cached = body;
		}
		return body;
	});
	await f.value.observe();
	await assert.rejects(() => f.value.observe());
	assert.equal(f.value.status().closed, true);
	assert.equal(f.requests.length, 3);
});
test("signed witness regression or barrier resolution cannot initialize the selected generation", async () => {
	for (const change of ["regression", "barrier"]) {
		const f = session(async (body, req, count) => {
			if (change === "barrier") body.observation.state.winner = "BARRIER";
			else if (count > 2) {
				body.observation.state.witnessVersion = "2";
				body.observation.head.witnessVersion = "2";
			}
			return resign(body, req.kind);
		});
		if (change === "regression") await f.value.observe();
		await assert.rejects(() => f.value.observe());
		assert.equal(f.value.status().uncertain, true);
	}
});
test("shutdown during an observation drains and cannot publish a late pair", async () => {
	let release;
	let started;
	const ready = new Promise((resolve) => {
		started = resolve;
	});
	const f = session(async (body) => {
		started();
		await new Promise((resolve) => {
			release = resolve;
		});
		return body;
	});
	const pending = f.value.observe();
	const rejection = assert.rejects(pending);
	await ready;
	const closing = f.value.close();
	release();
	await Promise.all([rejection, closing]);
	assert.equal(f.requests.length, 1);
	assert.equal(f.value.status().witnessPairObserved, false);
	assert.equal(f.value.status().uncertain, true);
});

test("host bootstrap consumes fresh witnesses and binds real authority RPC identity", async () => {
	const f = session();
	const bindings = await f.value.resolveBindings();
	assert.equal(f.closes(), 0);
	await assert.rejects(() => f.value.resolveBindings());
	await assert.rejects(() => f.value.observe());
	assert.equal(f.requests.length, 2);
	assert.throws(() => assertOperationalV2UnifiedWitnessBindings(bindings));
	assert.throws(() =>
		deriveOperationalV2AuthorityIdentity({
			bindings: { ...bindings },
			verifiedHandover: artifacts.verifiedHandover,
		}),
	);
	const calls = [];
	const channel = createOperationalV2DispatchChannelFixture({
		async exchange(method, body) {
			const request = captureOperationalV2AuthorityRequest(
				method,
				JSON.parse(body),
			);
			calls.push(request);
			const remoteState =
				method === "observeHead"
					? "CONFIRMED"
					: method === "observe"
						? Object.hasOwn(request.payload, "position")
							? "CONFIRMED"
							: "PREPARED"
						: "UNCERTAIN";
			return Buffer.from(
				JSON.stringify(
					buildOperationalV2AuthorityResponse(method, request, body, {
						transport: "RESPONSE_RECEIVED",
						remoteState,
						clean: false,
						admission: false,
						ack: false,
					}),
				),
			);
		},
	});
	const client = createOperationalV2DispatchClient({
		bindings,
		verifiedHandover: artifacts.verifiedHandover,
		channel,
	});
	const identity = deriveOperationalV2AuthorityIdentity({
		bindings,
		verifiedHandover: artifacts.verifiedHandover,
	});
	const base = {
		operationId: "host-operation",
		operationType: "nonce",
		expectedVersion: "0",
		previousPosition: "0",
		previousCommitment: "a".repeat(64),
	};
	const full = { ...base, position: "1", nextCommitment: "b".repeat(64) };
	assert.equal(
		(
			await client.observeHead({
				expectedVersion: "0",
				previousPosition: "0",
				previousCommitment: base.previousCommitment,
			})
		).remoteState,
		"CONFIRMED",
	);
	await client.reserve(base);
	assert.equal((await client.observe(base)).remoteState, "PREPARED");
	await client.confirm(full);
	assert.equal((await client.observe(full)).remoteState, "CONFIRMED");
	assert.equal(calls.length, 5);
	assert.ok(
		calls.every(
			(request) =>
				request.identity.storeId === "main" &&
				request.identity.generationId === artifacts.anchor.generationId,
		),
	);
	await f.value.close();
	assert.equal(f.closes(), 1);
	await assert.rejects(() => client.reserve(base));
	assert.throws(() =>
		buildOperationalV2AuthorityRequest({
			method: "reserve",
			identity,
			payload: base,
		}),
	);
	assert.equal(calls.length, 5);
	await client.closeAndWait();
});

test("host capability is refused after failed observation or transport uncertainty", async () => {
	const bad = session(async (body) => ({
		...body,
		signature: Buffer.alloc(64).toString("base64url"),
	}));
	await assert.rejects(() => bad.value.resolveBindings());
	await assert.rejects(() => bad.value.resolveBindings());
	const f = session();
	const bindings = await f.value.resolveBindings();
	const client = createOperationalV2DispatchClient({
		bindings,
		verifiedHandover: artifacts.verifiedHandover,
		channel: createOperationalV2DispatchChannelFixture({
			exchange: async () => {
				throw new Error("lost");
			},
		}),
	});
	const payload = {
		expectedVersion: "0",
		previousPosition: "0",
		previousCommitment: "a".repeat(64),
	};
	assert.equal((await client.observeHead(payload)).transport, "UNKNOWN");
	assert.throws(() =>
		deriveOperationalV2AuthorityIdentity({
			bindings,
			verifiedHandover: artifacts.verifiedHandover,
		}),
	);
	await f.value.close();
});

test("host client exclusively claims its capability and drains responses during close", async () => {
	const f = session();
	const bindings = await f.value.resolveBindings();
	let started;
	let release;
	const ready = new Promise((resolve) => {
		started = resolve;
	});
	const pending = new Promise((resolve) => {
		release = resolve;
	});
	const channel = createOperationalV2DispatchChannelFixture({
		async exchange(method, body) {
			started();
			await pending;
			const request = captureOperationalV2AuthorityRequest(
				method,
				JSON.parse(body),
			);
			return Buffer.from(
				JSON.stringify(
					buildOperationalV2AuthorityResponse(method, request, body, {
						transport: "RESPONSE_RECEIVED",
						remoteState: "CONFIRMED",
						clean: false,
						admission: false,
						ack: false,
					}),
				),
			);
		},
	});
	const options = {
		bindings,
		verifiedHandover: artifacts.verifiedHandover,
		channel,
	};
	const client = createOperationalV2DispatchClient(options);
	assert.throws(() => createOperationalV2DispatchClient(options));
	assert.throws(() =>
		createOperationalV2DispatchClient({
			...options,
			channel: createOperationalV2DispatchChannelFixture({
				exchange: async () => {
					throw new Error("unused");
				},
			}),
		}),
	);
	const call = client.observeHead({
		expectedVersion: "0",
		previousPosition: "0",
		previousCommitment: "a".repeat(64),
	});
	await ready;
	let closed = false;
	const closing = client.closeAndWait().then(() => {
		closed = true;
	});
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(closed, false);
	release();
	assert.equal((await call).transport, "UNKNOWN");
	await closing;
	assert.equal(closed, true);
	assert.equal(client.status().busy, false);
	await f.value.close();
});
