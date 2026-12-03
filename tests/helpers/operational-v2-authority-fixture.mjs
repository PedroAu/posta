import { deriveOperationalAuthorityGenerationGenesisV2 } from "../../server/intake/operational-authority-generation-genesis-v2.mjs";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { administrativeWitnessObservationBytes } from "../../server/intake/administrative-witness-admin-command.mjs";
import { dlqMediatorBindingBytes } from "../../server/intake/dlq-mediator-composition.mjs";
import { serializeAdministrativeWitnessState } from "../../server/intake/experimental-administrative-witness-sqlite.mjs";
import { mediatorBindingBytes } from "../../server/intake/mediator-composition-candidate.mjs";
import {
	operationalAuthorityGenerationRecordBytes,
	operationalAuthorityHandoverClosedSigningBytes,
	verifyOperationalAuthorityHandoverClosed,
} from "../../server/intake/operational-authority-handover-closed-contract.mjs";
import { createOperationalV2SignedWitness } from "../../server/intake/operational-v2-signed-witness.mjs";
import { resolveOperationalV2UnifiedWitnessBindings } from "../../server/intake/operational-v2-unified-witness-bindings.mjs";
import { createOperationalV2WitnessObserverClient } from "../../server/intake/operational-v2-witness-observer-client.mjs";
import { authorityAnchorSigningBytes } from "../../server/intake/signed-authority-anchor.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const h = (character) => character.repeat(64);

export const operationalV2AuthorityFixtureIdentity = Object.freeze({
	installationId: "install-v2",
	storeId: "main",
	generationId: "generation-v2",
	epochId: "epoch-v2",
	rootVersion: "7",
	sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
	apiId: "abcde",
	certificateSha256: h("c"),
	table: Object.freeze({
		account: "620444453976",
		region: "us-east-2",
		tableName: "posta-fixture",
		tableId: "44444444-4444-4444-8444-444444444444",
	}),
});

function anchor(storeId, administrativeKeys) {
	const fixture = operationalV2AuthorityFixtureIdentity;
	const payload = {
		format: 1,
		installationId: fixture.installationId,
		storeId,
		rootVersion: fixture.rootVersion,
		table: fixture.table,
	};
	const bytes = authorityAnchorSigningBytes(payload);
	return Object.freeze({
		payload,
		digest: digest(bytes),
		envelope: Object.freeze({
			payload,
			signature: sign(null, bytes, administrativeKeys.privateKey).toString(
				"base64url",
			),
		}),
	});
}

function bundle(kind, administrativeKeys, certificateSha256) {
	const fixture = operationalV2AuthorityFixtureIdentity;
	const certificate = certificateSha256 ?? fixture.certificateSha256;
	const main = kind === "main";
	const root = anchor(kind, administrativeKeys);
	const binding = main
		? {
				installationId: fixture.installationId,
				storeId: fixture.storeId,
				generationId: fixture.generationId,
				epochId: fixture.epochId,
				apiId: fixture.apiId,
				certificateSha256: certificate,
				anchorDigest: root.digest,
				rootVersion: fixture.rootVersion,
			}
		: {
				installationId: fixture.installationId,
				generationId: fixture.generationId,
				epochId: fixture.epochId,
				sessionId: fixture.sessionId,
				apiId: fixture.apiId,
				certificateSha256: certificate,
				anchorDigest: root.digest,
				rootVersion: fixture.rootVersion,
			};
	const bytes = main
		? mediatorBindingBytes(binding)
		: dlqMediatorBindingBytes(binding);
	return Object.freeze({
		envelope: root.envelope,
		binding,
		bindingSignature: sign(null, bytes, administrativeKeys.privateKey).toString(
			"base64url",
		),
		expectedAnchorDigest: root.digest,
		expectedBindingDigest: digest(bytes),
		expectedRootVersion: fixture.rootVersion,
		publicKeyPem: administrativeKeys.publicKey.export({
			type: "spki",
			format: "pem",
		}),
	});
}

function identity(kind, values) {
	const fixture = operationalV2AuthorityFixtureIdentity;
	return Object.freeze({
		installationId: fixture.installationId,
		generationId: values.generationId,
		epochId: values.epochId,
		subjectId: kind === "main" ? fixture.storeId : values.sessionId,
		rootVersion: values.rootVersion,
		bindingDigest: values.bindingDigest,
		table: fixture.table,
	});
}

function plan(kind, selected) {
	const fixture = operationalV2AuthorityFixtureIdentity;
	const previous = identity(kind, {
		generationId: "generation-old",
		epochId: "epoch-old",
		sessionId: "22222222-2222-4222-8222-222222222222",
		rootVersion: "6",
		bindingDigest: h(kind === "main" ? "8" : "9"),
	});
	const pending = identity(kind, selected);
	const barrier = identity(kind, {
		generationId: `barrier-${kind}`,
		epochId: `barrier-${kind}`,
		sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
		rootVersion: fixture.rootVersion,
		bindingDigest: h("3"),
	});
	const summaryIdentity = (value) => ({
		installationId: value.installationId,
		generationId: value.generationId,
		epochId: value.epochId,
		rootVersion: value.rootVersion,
		digest: value.bindingDigest,
		table: value.table,
		...(kind === "main"
			? { storeId: value.subjectId }
			: { sessionId: value.subjectId }),
	});
	const summary = {
		kind,
		previous: summaryIdentity(previous),
		pending: summaryIdentity(pending),
		barrier: summaryIdentity(barrier),
	};
	return Object.freeze({
		format: 1,
		operationId: digest(
			Buffer.from(
				JSON.stringify(["posta/two-domain-root-transition/v1", summary]),
			),
		),
		kind,
		previous,
		pending,
		barrier,
		clean: false,
		admission: false,
		ack: false,
		send: false,
	});
}

function pins(kind, observerKeys) {
	return Object.freeze({
		authorityDomainId: "cloudflare-rhcursos",
		objectId: `${kind}-object-v2`,
		witnessId: `${kind}-witness-v2`,
		observerKeyId: digest(
			observerKeys.publicKey.export({ type: "spki", format: "der" }),
		),
	});
}

function signedObservation(kind, selectedPlan, selectedPins, request, keys) {
	const authorizationDigest = kind === "main" ? h("4") : h("5");
	const state = {
		format: 1,
		witnessId: selectedPins.witnessId,
		witnessVersion: "3",
		authorizationDigest,
		operationId: selectedPlan.operationId,
		kind,
		plan: selectedPlan,
		state: "RESOLVED",
		winner: "PENDING",
	};
	const head = {
		operationId: selectedPlan.operationId,
		witnessVersion: state.witnessVersion,
		stateSha256: digest(
			Buffer.from(serializeAdministrativeWitnessState(state), "utf8"),
		),
		ledgerDigest: kind === "main" ? h("6") : h("7"),
		authorizationDigest,
	};
	const observation = {
		format: 2,
		...selectedPins,
		challenge: request.challenge,
		request: "observe",
		operationId: selectedPlan.operationId,
		state,
		head,
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	};
	return {
		observation,
		signature: sign(
			null,
			administrativeWitnessObservationBytes(observation),
			keys.privateKey,
		).toString("base64url"),
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	};
}

function generationRecordBytes(value, next) {
	const head = next ? value.newGenesis : value.oldHead;
	return Buffer.from(
		JSON.stringify([
			"posta/operational-authority-generation/v2",
			value.installationId,
			value.storeId,
			next ? value.newGenerationId : value.oldGenerationId,
			next ? value.newEpochId : value.oldEpochId,
			next ? value.newSessionId : value.oldSessionId,
			next ? value.newRootVersion : value.oldRootVersion,
			next ? value.newMainBindingDigest : value.oldMainBindingDigest,
			next ? value.newDlqBindingDigest : value.oldDlqBindingDigest,
			next ? value.newMainWitnessDigest : value.oldMainWitnessDigest,
			next ? value.newDlqWitnessDigest : value.oldDlqWitnessDigest,
			next ? value.newMainRootDigest : value.oldMainRootDigest,
			next ? value.newDlqRootDigest : value.oldDlqRootDigest,
			head.position,
			head.version,
			head.commitment,
			head.snapshot,
		]),
	);
}

function dlqHeadBytes(value) {
	return Buffer.from(
		JSON.stringify([
			"posta/operational-authority-dlq-head/v2",
			value.installationId,
			value.oldDlqHead.form,
			value.oldDlqHead.state,
			...(value.oldDlqHead.form === "USED"
				? [value.oldDlqHead.reservationId, value.oldDlqHead.operationKind]
				: []),
		]),
	);
}

function handoverPayload(main, dlq, witnessPinsDigests, overrides, genesisIntegrityKey) {
	const fixture = operationalV2AuthorityFixtureIdentity;
	const provisional = {
		format: 1,
		protocol: "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2",
		handoverId: "11111111-1111-4111-8111-111111111111",
		installationId: fixture.installationId,
		storeId: fixture.storeId,
		oldGenerationId: "generation-old",
		newGenerationId: fixture.generationId,
		oldEpochId: "epoch-old",
		newEpochId: fixture.epochId,
		oldSessionId: "22222222-2222-4222-8222-222222222222",
		newSessionId: fixture.sessionId,
		oldRootVersion: "6",
		newRootVersion: fixture.rootVersion,
		oldMainBindingDigest: h("8"),
		newMainBindingDigest: main.expectedBindingDigest,
		oldDlqBindingDigest: h("9"),
		newDlqBindingDigest: dlq.expectedBindingDigest,
		oldMainWitnessDigest: h("a"),
		newMainWitnessDigest: witnessPinsDigests.main,
		oldDlqWitnessDigest: h("c"),
		newDlqWitnessDigest: witnessPinsDigests.dlq,
		oldMainRootDigest: h("e"),
		newMainRootDigest: main.expectedAnchorDigest,
		oldDlqRootDigest: h("f"),
		newDlqRootDigest: dlq.expectedAnchorDigest,
		table: fixture.table,
		oldHead: {
			position: "19",
			version: "41",
			commitment: h("1"),
			snapshot: h("2"),
		},
		newGenesis: {
			position: "0",
			version: "42",
			commitment: h("3"),
			snapshot: h("4"),
		},
		oldDlqHead: { form: "INITIAL", state: "READY" },
		...overrides,
	};
	const withGenerationDigests = {
		...provisional,
		oldGenerationRecordSha256: digest(
			generationRecordBytes(provisional, false),
		),
		newGenerationRecordSha256: digest(generationRecordBytes(provisional, true)),
	};
    const complete = {...withGenerationDigests,oldDlqHeadSha256:digest(dlqHeadBytes(withGenerationDigests))};
    if(genesisIntegrityKey) {
        complete.newGenesis=deriveOperationalAuthorityGenerationGenesisV2(complete,genesisIntegrityKey);
        complete.newGenerationRecordSha256=digest(generationRecordBytes(complete,true));
    }
    return Object.freeze(complete);
}

export async function createOperationalV2AuthorityFixture({
	handoverOverrides = {},
    genesisIntegrityKey,
	certificateSha256,
} = {}) {
	if (
		process.env.NODE_ENV !== "production" ||
		!process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw new Error("operational v2 authority fixture unavailable");
	const fixture = operationalV2AuthorityFixtureIdentity;
	const administrativeKeys = generateKeyPairSync("ed25519");
	const witnessKeys = {
		main: generateKeyPairSync("ed25519"),
		dlq: generateKeyPairSync("ed25519"),
	};
	const observerKeys = {
		main: generateKeyPairSync("ed25519"),
		dlq: generateKeyPairSync("ed25519"),
	};
	const main = bundle("main", administrativeKeys, certificateSha256);
	const dlq = bundle("dlq", administrativeKeys, certificateSha256);
	const plans = {
		main: plan("main", {
			generationId: fixture.generationId,
			epochId: fixture.epochId,
			rootVersion: fixture.rootVersion,
			bindingDigest: main.expectedBindingDigest,
		}),
		dlq: plan("dlq", {
			generationId: fixture.generationId,
			epochId: fixture.epochId,
			sessionId: fixture.sessionId,
			rootVersion: fixture.rootVersion,
			bindingDigest: dlq.expectedBindingDigest,
		}),
	};
	const witnessPins = {
		main: pins("main", observerKeys.main),
		dlq: pins("dlq", observerKeys.dlq),
	};
	const witnessPinsBytes = {
		main: Buffer.from(JSON.stringify(witnessPins.main)),
		dlq: Buffer.from(JSON.stringify(witnessPins.dlq)),
	};
	const witnessPinsDigests = Object.freeze({
		main: digest(witnessPinsBytes.main),
		dlq: digest(witnessPinsBytes.dlq),
	});
	const observerFetch = async (url, init) => {
		const kind = new URL(url).hostname.startsWith("main-") ? "main" : "dlq";
		const body = JSON.stringify(
			signedObservation(
				kind,
				plans[kind],
				witnessPins[kind],
				JSON.parse(init.body),
				witnessKeys[kind],
			),
		);
		return new Response(body, {
			status: 200,
			headers: {
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(body)),
			},
		});
	};
	const previousFetch = globalThis.fetch;
	let bindings;
	try {
		globalThis.fetch = observerFetch;
		const signedWitness = (kind) => {
			const observerClient = createOperationalV2WitnessObserverClient({
				endpoint: `https://${kind}-witness.example.com/v2/witness/observe`,
				serviceTokenClientId:
					`${kind === "main" ? "1" : "3"}`.repeat(32) + ".access",
				serviceTokenClientSecret: `${kind === "main" ? "2" : "4"}`.repeat(64),
				timeoutMs: 1_000,
				maxResponseBytes: 16_384,
			});
			return createOperationalV2SignedWitness({
				plan: plans[kind],
				publicKey: witnessKeys[kind].publicKey,
				pinsBytes: Buffer.from(witnessPinsBytes[kind]),
				...witnessPins[kind],
				observerClient,
				timeoutMs: 1_500,
			});
		};
		bindings = await resolveOperationalV2UnifiedWitnessBindings({
			mainPlan: plans.main,
			dlqPlan: plans.dlq,
			mainWitness: signedWitness("main"),
			dlqWitness: signedWitness("dlq"),
			mainBundleBytes: Buffer.from(JSON.stringify(main)),
			dlqBundleBytes: Buffer.from(JSON.stringify(dlq)),
			administrativePublicKeyPem: administrativeKeys.publicKey.export({
				type: "spki",
				format: "pem",
			}),
		});
	} finally {
		globalThis.fetch = previousFetch;
	}
	const payload = handoverPayload(
		main,
		dlq,
		witnessPinsDigests,
		handoverOverrides,
        genesisIntegrityKey,
	);
	const handoverBytes = operationalAuthorityHandoverClosedSigningBytes(payload);
	const verifiedHandover = verifyOperationalAuthorityHandoverClosed({
		envelope: {
			payload,
			signature: sign(
				null,
				handoverBytes,
				administrativeKeys.privateKey,
			).toString("base64url"),
		},
		publicKey: administrativeKeys.publicKey,
		expectedDigest: digest(handoverBytes),
	});
	const artifacts = Object.freeze({
		mainPlanBytes: Buffer.from(JSON.stringify(plans.main)),
		dlqPlanBytes: Buffer.from(JSON.stringify(plans.dlq)),
		mainBundleBytes: Buffer.from(JSON.stringify(main)),
		dlqBundleBytes: Buffer.from(JSON.stringify(dlq)),
		administrativePublicKeyPem: administrativeKeys.publicKey.export({
			type: "spki",
			format: "pem",
		}),
		mainWitnessPublicKeyPem: witnessKeys.main.publicKey.export({
			type: "spki",
			format: "pem",
		}),
		dlqWitnessPublicKeyPem: witnessKeys.dlq.publicKey.export({
			type: "spki",
			format: "pem",
		}),
		mainWitnessPinsBytes: Buffer.from(witnessPinsBytes.main),
		dlqWitnessPinsBytes: Buffer.from(witnessPinsBytes.dlq),
	});
	const environment = Object.freeze({
		mainWitnessEndpoint: "https://main-witness.example.com/v2/witness/observe",
		mainServiceTokenClientId: `${"1".repeat(32)}.access`,
		mainServiceTokenClientSecret: "2".repeat(64),
		dlqWitnessEndpoint: "https://dlq-witness.example.com/v2/witness/observe",
		dlqServiceTokenClientId: `${"3".repeat(32)}.access`,
		dlqServiceTokenClientSecret: "4".repeat(64),
	});
	return Object.freeze({
		bindings,
		verifiedHandover,
		main,
		dlq,
		witnessKeys,
		artifacts,
		environment,
		observerFetch,
		identity: Object.freeze({
			...fixture,
			...(certificateSha256 === undefined ? {} : { certificateSha256 }),
		}),
	});
}
