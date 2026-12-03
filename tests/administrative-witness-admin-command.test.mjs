import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { after, before, test } from "node:test";
import {
	administrativeWitnessAdminCommandBytes,
	administrativeWitnessAdminReceiptBytes,
	administrativeWitnessLedgerEntryBytes,
	administrativeWitnessObservationBytes,
	administrativeWitnessResolutionEvidenceBytes,
	applyVerifiedAdministrativeWitnessAdminCommand,
	authenticateAdministrativeWitnessAdminReplay,
	captureAdministrativeWitnessHead,
	verifyAdministrativeWitnessAdminCommand,
} from "../server/intake/administrative-witness-admin-command.mjs";
import { applyAdministrativeWitnessRequest } from "../server/intake/administrative-witness-state.mjs";
import { serializeAdministrativeWitnessState } from "../server/intake/experimental-administrative-witness-sqlite.mjs";
import {
	fixtureAdministrativeWitness,
	requestAdministrativeWitness,
} from "./fixtures/administrative-witness.mjs";

const previousNodeEnv = process.env.NODE_ENV;
const adminKeys = generateKeyPairSync("ed25519");
const observerKeys = generateKeyPairSync("ed25519");
const otherKeys = generateKeyPairSync("ed25519");
const witnessKeys = generateKeyPairSync("ed25519");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const adminKeyId = digest(
	adminKeys.publicKey.export({ type: "spki", format: "der" }),
);
const observerKeyId = digest(
	observerKeys.publicKey.export({ type: "spki", format: "der" }),
);
const issuedAt = "2026-11-14T12:00:00.000Z";
const expiresAt = "2026-11-14T12:05:00.000Z";
const now = Date.parse("2026-11-14T12:01:00.000Z");
const identity = {
	authorityDomainId: "cloudflare-rhcursos",
	objectId: "posta-main-object",
	witnessId: "posta-main-witness",
	adminKeyId,
	observerKeyId,
};

before(() => {
	process.env.NODE_ENV = "test";
});
after(() => {
	if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = previousNodeEnv;
});

function nonce(byte) {
	return Buffer.alloc(32, byte).toString("base64url");
}

function evidence(plan, winner = "PENDING", overrides = {}) {
	const selected = winner === "PENDING" ? plan.pending : plan.barrier;
	const value = {
		format: 1,
		authorityDomainId: identity.authorityDomainId,
		objectId: identity.objectId,
		witnessId: identity.witnessId,
		observerKeyId,
		operationId: plan.operationId,
		kind: plan.kind,
		winner,
		rootVersion: selected.rootVersion,
		bindingDigest: selected.bindingDigest ?? selected.digest,
		observationDigest: "d".repeat(64),
		observedAt: issuedAt,
		...overrides,
	};
	return {
		evidence: value,
		signature: sign(
			null,
			administrativeWitnessResolutionEvidenceBytes(value),
			observerKeys.privateKey,
		).toString("base64url"),
	};
}

function command(
	action,
	{
		plan = null,
		request = null,
		expectedHead = null,
		resolutionEvidence = null,
		nonceByte = 1,
		overrides = {},
	} = {},
) {
	return {
		format: 2,
		...identity,
		action,
		nonce: nonce(nonceByte),
		issuedAt,
		expiresAt,
		expectedHead,
		plan,
		request,
		resolutionEvidence,
		...overrides,
	};
}

function envelope(value, key = adminKeys.privateKey) {
	return {
		command: value,
		signature: sign(
			null,
			administrativeWitnessAdminCommandBytes(value),
			key,
		).toString("base64url"),
	};
}

function verifyCommand(value, changes = {}) {
	return verifyAdministrativeWitnessAdminCommand({
		envelope: envelope(value),
		adminPublicKey: adminKeys.publicKey,
		observerPublicKey: observerKeys.publicKey,
		expectedAuthorityDomainId: identity.authorityDomainId,
		expectedObjectId: identity.objectId,
		expectedWitnessId: identity.witnessId,
		expectedAdminKeyId: adminKeyId,
		expectedObserverKeyId: observerKeyId,
		now,
		maxValidityMs: 300_000,
		...changes,
	});
}

function authenticateReplay(value, changes = {}) {
	return authenticateAdministrativeWitnessAdminReplay({
		envelope: envelope(value),
		adminPublicKey: adminKeys.publicKey,
		observerPublicKey: observerKeys.publicKey,
		expectedAuthorityDomainId: identity.authorityDomainId,
		expectedObjectId: identity.objectId,
		expectedWitnessId: identity.witnessId,
		expectedAdminKeyId: adminKeyId,
		expectedObserverKeyId: observerKeyId,
		...changes,
	});
}

function apply(value, currentState = null, currentHead = null) {
	return applyVerifiedAdministrativeWitnessAdminCommand({
		currentState,
		currentHead,
		capability: verifyCommand(value),
	});
}

function rawIdentity(value) {
	return {
		installationId: value.installationId,
		generationId: value.generationId,
		epochId: value.epochId,
		rootVersion: value.rootVersion,
		digest: value.bindingDigest ?? value.digest,
		table: value.table,
		storeId: value.subjectId ?? value.storeId,
	};
}

function nextPlan(previous) {
	const prev = rawIdentity(previous);
	const binding = (version, generationId, epochId, fill) => ({
		...prev,
		rootVersion: version,
		generationId,
		epochId,
		digest: fill.repeat(64),
	});
	const summary = {
		kind: "main",
		previous: prev,
		pending: binding(
			(BigInt(prev.rootVersion) + 1n).toString(),
			"g4",
			"e4",
			"4",
		),
		barrier: binding(
			(BigInt(prev.rootVersion) + 1n).toString(),
			"g5",
			"e5",
			"5",
		),
	};
	const operationId = digest(
		Buffer.from(
			JSON.stringify(["posta/two-domain-root-transition/v1", summary]),
		),
	);
	return {
		format: 1,
		operationId,
		...summary,
		clean: false,
		admission: false,
		ack: false,
		send: false,
	};
}

test("signed genesis produces a deterministic state, ledger head and closed receipt", () => {
	const { plan } = fixtureAdministrativeWitness();
	const value = command("genesis", { plan });
	assert.deepEqual(
		administrativeWitnessAdminCommandBytes(value),
		administrativeWitnessAdminCommandBytes(value),
	);
	const result = apply(value);
	assert.equal(result.state.state, "PROVISIONED");
	assert.equal(result.state.witnessVersion, "1");
	assert.equal(result.entry.previousLedgerDigest, null);
	assert.equal(result.entry.commandDigest, result.state.authorizationDigest);
	assert.deepEqual(
		administrativeWitnessLedgerEntryBytes(result.entry),
		administrativeWitnessLedgerEntryBytes(result.entry),
	);
	assert.deepEqual(captureAdministrativeWitnessHead(result.head), result.head);
	assert.deepEqual(
		administrativeWitnessAdminReceiptBytes(result.receipt),
		administrativeWitnessAdminReceiptBytes(result.receipt),
	);
	assert.throws(
		() =>
			administrativeWitnessAdminReceiptBytes({
				...result.receipt,
				send: true,
			}),
		/unavailable/,
	);
	assert.equal(
		result.head.stateSha256,
		digest(Buffer.from(serializeAdministrativeWitnessState(result.state))),
	);
	assert.deepEqual(
		{
			admission: result.admission,
			ack: result.ack,
			deletePermitted: result.deletePermitted,
			send: result.send,
		},
		{ admission: false, ack: false, deletePermitted: false, send: false },
	);
	assert.equal(Object.isFrozen(result.state), true);
});

test("reserve and independently evidenced resolve advance one version each", () => {
	const { plan } = fixtureAdministrativeWitness();
	const genesis = apply(command("genesis", { plan }));
	const reserveRequest = requestAdministrativeWitness(plan, "reserve", {
		minimumWitnessVersion: "1",
	});
	const reserved = apply(
		command("reserve", {
			request: reserveRequest,
			expectedHead: genesis.head,
			nonceByte: 2,
		}),
		genesis.state,
		genesis.head,
	);
	assert.equal(reserved.state.state, "PREPARED");
	assert.equal(reserved.state.witnessVersion, "2");
	assert.equal(reserved.entry.previousLedgerDigest, genesis.head.ledgerDigest);
	const resolveRequest = requestAdministrativeWitness(plan, "resolve", {
		minimumWitnessVersion: "2",
	});
	const resolved = apply(
		command("resolve", {
			request: resolveRequest,
			expectedHead: reserved.head,
			resolutionEvidence: evidence(plan),
			nonceByte: 3,
		}),
		reserved.state,
		reserved.head,
	);
	assert.equal(resolved.state.state, "RESOLVED");
	assert.equal(resolved.state.winner, "PENDING");
	assert.equal(resolved.state.witnessVersion, "3");
});

test("v2 observation signature binds identities, challenge, canonical state and complete head", () => {
	const { plan } = fixtureAdministrativeWitness();
	const genesis = apply(command("genesis", { plan }));
	const reserved = apply(
		command("reserve", {
			request: requestAdministrativeWitness(plan, "reserve", {
				minimumWitnessVersion: "1",
			}),
			expectedHead: genesis.head,
			nonceByte: 2,
		}),
		genesis.state,
		genesis.head,
	);
	const observation = {
		format: 2,
		authorityDomainId: identity.authorityDomainId,
		objectId: identity.objectId,
		witnessId: identity.witnessId,
		observerKeyId,
		challenge: nonce(9),
		request: "observe",
		operationId: reserved.state.operationId,
		state: reserved.state,
		head: reserved.head,
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	};
	const bytes = administrativeWitnessObservationBytes(observation);
	const signature = sign(null, bytes, witnessKeys.privateKey);
	assert.equal(verify(null, bytes, witnessKeys.publicKey, signature), true);
	const sorted = (value) => {
		if (Array.isArray(value)) return value.map(sorted);
		if (value && typeof value === "object") {
			return Object.fromEntries(
				Object.keys(value)
					.sort()
					.map((key) => [key, sorted(value[key])]),
			);
		}
		return value;
	};
	const transported = JSON.parse(JSON.stringify(sorted(observation)));
	const transportedBytes = administrativeWitnessObservationBytes(transported);
	assert.deepEqual(transportedBytes, bytes);
	assert.equal(
		verify(null, transportedBytes, witnessKeys.publicKey, signature),
		true,
	);
	for (const tampered of [
		{ ...observation, challenge: nonce(8) },
		{
			...observation,
			head: { ...observation.head, ledgerDigest: "0".repeat(64) },
		},
		{
			...observation,
			head: { ...observation.head, authorizationDigest: "0".repeat(64) },
		},
		{ ...observation, head: { ...observation.head, witnessVersion: "3" } },
		{
			...observation,
			state: { ...observation.state, state: "RESOLVED", winner: "PENDING" },
		},
	]) {
		try {
			const changed = administrativeWitnessObservationBytes(tampered);
			assert.equal(
				verify(null, changed, witnessKeys.publicKey, signature),
				false,
			);
		} catch (error) {
			assert.match(error.message, /unavailable/);
		}
	}
	const v1Response = applyAdministrativeWitnessRequest({
		current: reserved.state,
		request: requestAdministrativeWitness(plan, "observe", {
			minimumWitnessVersion: "2",
		}),
	}).response;
	assert.throws(
		() => administrativeWitnessObservationBytes(v1Response),
		/unavailable/,
	);
});

test("resolve rejects absent, forged or winner-divergent observer evidence", () => {
	const { plan } = fixtureAdministrativeWitness();
	const genesis = apply(command("genesis", { plan }));
	const reserved = apply(
		command("reserve", {
			request: requestAdministrativeWitness(plan, "reserve", {
				minimumWitnessVersion: "1",
			}),
			expectedHead: genesis.head,
			nonceByte: 2,
		}),
		genesis.state,
		genesis.head,
	);
	const request = requestAdministrativeWitness(plan, "resolve", {
		minimumWitnessVersion: "2",
	});
	assert.throws(
		() =>
			verifyCommand(
				command("resolve", {
					request,
					expectedHead: reserved.head,
					nonceByte: 3,
				}),
			),
		/unavailable/,
	);
	const forged = evidence(plan);
	forged.signature = sign(
		null,
		administrativeWitnessResolutionEvidenceBytes(forged.evidence),
		otherKeys.privateKey,
	).toString("base64url");
	assert.throws(
		() =>
			verifyCommand(
				command("resolve", {
					request,
					expectedHead: reserved.head,
					resolutionEvidence: forged,
					nonceByte: 3,
				}),
			),
		/unavailable/,
	);
	assert.throws(
		() =>
			verifyCommand(
				command("resolve", {
					request,
					expectedHead: reserved.head,
					resolutionEvidence: evidence(plan, "BARRIER"),
					nonceByte: 3,
				}),
			),
		/unavailable/,
	);
});

test("barrier resolution is authorized by the selected observer evidence", () => {
	const { plan } = fixtureAdministrativeWitness();
	const genesis = apply(command("genesis", { plan }));
	const reserved = apply(
		command("reserve", {
			request: requestAdministrativeWitness(plan, "reserve", {
				minimumWitnessVersion: "1",
			}),
			expectedHead: genesis.head,
			nonceByte: 2,
		}),
		genesis.state,
		genesis.head,
	);
	const request = requestAdministrativeWitness(plan, "resolve", {
		winner: "BARRIER",
		minimumWitnessVersion: "2",
	});
	const resolved = apply(
		command("resolve", {
			request,
			expectedHead: reserved.head,
			resolutionEvidence: evidence(plan, "BARRIER"),
			nonceByte: 3,
		}),
		reserved.state,
		reserved.head,
	);
	assert.equal(resolved.state.state, "RESOLVED");
	assert.equal(resolved.state.winner, "BARRIER");
	assert.equal(resolved.state.witnessVersion, "3");
});

test("rotation links the resolved winner and installs a new operation monotonically", () => {
	const { plan } = fixtureAdministrativeWitness();
	const genesis = apply(command("genesis", { plan }));
	const reserved = apply(
		command("reserve", {
			request: requestAdministrativeWitness(plan, "reserve", {
				minimumWitnessVersion: "1",
			}),
			expectedHead: genesis.head,
			nonceByte: 2,
		}),
		genesis.state,
		genesis.head,
	);
	const resolved = apply(
		command("resolve", {
			request: requestAdministrativeWitness(plan, "resolve", {
				minimumWitnessVersion: "2",
			}),
			expectedHead: reserved.head,
			resolutionEvidence: evidence(plan),
			nonceByte: 3,
		}),
		reserved.state,
		reserved.head,
	);
	const rotatedPlan = nextPlan(plan.pending);
	const rotated = apply(
		command("rotate", {
			plan: rotatedPlan,
			expectedHead: resolved.head,
			nonceByte: 4,
		}),
		resolved.state,
		resolved.head,
	);
	assert.equal(rotated.state.state, "PROVISIONED");
	assert.equal(rotated.state.witnessVersion, "4");
	assert.equal(rotated.state.operationId, rotatedPlan.operationId);
	assert.equal(rotated.entry.previousLedgerDigest, resolved.head.ledgerDigest);

	const wrongPlan = nextPlan(plan.barrier);
	assert.throws(
		() =>
			apply(
				command("rotate", {
					plan: wrongPlan,
					expectedHead: resolved.head,
					nonceByte: 5,
				}),
				resolved.state,
				resolved.head,
			),
		/unavailable/,
	);
});

test("signature, identity, validity, head and raw capability failures are closed", () => {
	const { plan } = fixtureAdministrativeWitness();
	const value = command("genesis", { plan });
	assert.throws(
		() =>
			verifyAdministrativeWitnessAdminCommand({
				...{
					envelope: envelope(value, otherKeys.privateKey),
					adminPublicKey: adminKeys.publicKey,
					observerPublicKey: observerKeys.publicKey,
					expectedAuthorityDomainId: identity.authorityDomainId,
					expectedObjectId: identity.objectId,
					expectedWitnessId: identity.witnessId,
					expectedAdminKeyId: adminKeyId,
					expectedObserverKeyId: observerKeyId,
					now,
					maxValidityMs: 300_000,
				},
			}),
		/unavailable/,
	);
	assert.throws(
		() => verifyCommand(value, { now: Date.parse(expiresAt) }),
		/unavailable/,
	);
	assert.throws(
		() =>
			verifyCommand(
				command("genesis", {
					plan,
					overrides: { objectId: "other-object" },
				}),
			),
		/unavailable/,
	);
	assert.throws(
		() =>
			applyVerifiedAdministrativeWitnessAdminCommand({
				currentState: null,
				currentHead: null,
				capability: Object.freeze(Object.create(null)),
			}),
		/unavailable/,
	);
	const genesis = apply(value);
	assert.throws(
		() =>
			apply(
				command("reserve", {
					request: requestAdministrativeWitness(plan, "reserve", {
						minimumWitnessVersion: "1",
					}),
					expectedHead: { ...genesis.head, ledgerDigest: "0".repeat(64) },
					nonceByte: 2,
				}),
				genesis.state,
				genesis.head,
			),
		/unavailable/,
	);
});

test("replay authentication survives expiry but never grants an applicable capability", () => {
	const { plan } = fixtureAdministrativeWitness();
	const value = command("genesis", { plan });
	const authenticated = authenticateReplay(value);
	assert.equal(authenticated.action, "genesis");
	assert.equal(authenticated.nonce, value.nonce);
	assert.equal(
		authenticated.commandDigest,
		digest(administrativeWitnessAdminCommandBytes(value)),
	);
	assert.throws(
		() =>
			applyVerifiedAdministrativeWitnessAdminCommand({
				currentState: null,
				currentHead: null,
				capability: authenticated,
			}),
		/unavailable/,
	);
	assert.throws(
		() => verifyCommand(value, { now: Date.parse(expiresAt) + 1 }),
		/unavailable/,
	);
	assert.throws(
		() =>
			authenticateAdministrativeWitnessAdminReplay({
				...{
					envelope: {
						...envelope(value),
						signature: envelope(command("genesis", { plan, nonceByte: 9 }))
							.signature,
					},
					adminPublicKey: adminKeys.publicKey,
					observerPublicKey: observerKeys.publicKey,
					expectedAuthorityDomainId: identity.authorityDomainId,
					expectedObjectId: identity.objectId,
					expectedWitnessId: identity.witnessId,
					expectedAdminKeyId: adminKeyId,
					expectedObserverKeyId: observerKeyId,
				},
			}),
		/unavailable/,
	);
});

test("nonce or payload changes invalidate a signature and uint64 exhaustion blocks rotation", () => {
	const { plan } = fixtureAdministrativeWitness();
	const value = command("genesis", { plan });
	const signed = envelope(value);
	assert.throws(
		() =>
			verifyAdministrativeWitnessAdminCommand({
				envelope: {
					command: { ...value, nonce: nonce(9) },
					signature: signed.signature,
				},
				adminPublicKey: adminKeys.publicKey,
				observerPublicKey: observerKeys.publicKey,
				expectedAuthorityDomainId: identity.authorityDomainId,
				expectedObjectId: identity.objectId,
				expectedWitnessId: identity.witnessId,
				expectedAdminKeyId: adminKeyId,
				expectedObserverKeyId: observerKeyId,
				now,
				maxValidityMs: 300_000,
			}),
		/unavailable/,
	);
	const genesis = apply(value);
	const exhausted = {
		...genesis.state,
		witnessVersion: ((1n << 64n) - 1n).toString(),
		state: "RESOLVED",
		winner: "PENDING",
	};
	const stateJson = serializeAdministrativeWitnessState(exhausted);
	const exhaustedHead = {
		...genesis.head,
		witnessVersion: exhausted.witnessVersion,
		stateSha256: digest(Buffer.from(stateJson)),
	};
	assert.throws(
		() =>
			apply(
				command("rotate", {
					plan: nextPlan(plan.pending),
					expectedHead: exhaustedHead,
					nonceByte: 4,
				}),
				exhausted,
				exhaustedHead,
			),
		/unavailable/,
	);
});
