import { buildOperationalAuthorityCurrentGenerationV2Observation, buildOperationalAuthorityCurrentGenerationPreparedV2Observation, matchesOperationalAuthorityCurrentGenerationV2Records } from './operational-authority-handover-finalization-v2.mjs';
// Operational V2 per-operation guard. It accepts only witness-resolved V2
// bindings and a separately verified signed GENV2 handover. Every journal
// transaction is conditioned on both the ACTIVE main root and the exact,
// immutable generation record. It is not an authority source and grants no
// admission, acknowledgement, deletion, retry or sending capability.
import { createHash, timingSafeEqual } from "node:crypto";
import {
	DescribeTableCommand,
	TransactGetItemsCommand,
	TransactWriteItemsCommand,
} from "@aws-sdk/client-dynamodb";
import { capturePlainData } from "../plain-data.mjs";
import { createOperationalFreshnessBindingGuard } from "./freshness-binding-guard.mjs";
import {
	assertOperationalAuthorityHandoverClosed,
	operationalAuthorityGenerationRecordBytes,
} from "./operational-authority-handover-closed-contract.mjs";
import { assertOperationalV2UnifiedWitnessBindings } from "./operational-v2-unified-witness-bindings.mjs";

const unavailable = () =>
	new Error("operational v2 freshness binding unavailable");
const account = "620444453976";
const region = "us-east-2";
const tableFields = Object.freeze([
	"account",
	"region",
	"tableName",
	"tableId",
]);
const transactionDomain = Buffer.from(
	"posta/operational-v2-freshness-transaction/v1\0",
	"utf8",
);

const s = (value) => ({ S: value });
const n = (value) => ({ N: value });

function deepFreeze(value, seen = new WeakSet()) {
	if (!value || typeof value !== "object" || seen.has(value)) return value;
	seen.add(value);
	for (const child of Object.values(value)) deepFreeze(child, seen);
	return Object.freeze(value);
}

function activeLambda() {
	return (
		process.env.NODE_ENV === "production" &&
		typeof process.env.AWS_LAMBDA_FUNCTION_NAME === "string" &&
		process.env.AWS_LAMBDA_FUNCTION_NAME.length > 0
	);
}

function sameTable(left, right) {
	return tableFields.every((field) => left?.[field] === right?.[field]);
}

function sameDigest(left, right) {
	try {
		const a = Buffer.from(left, "hex");
		const b = Buffer.from(right, "hex");
		return a.length === 32 && b.length === 32 && timingSafeEqual(a, b);
	} catch {
		return false;
	}
}

function exactItem(actual, expected) {
	if (
		!actual ||
		typeof actual !== "object" ||
		Array.isArray(actual) ||
		Object.keys(actual).sort().join(",") !==
			Object.keys(expected).sort().join(",")
	)
		return false;
	return Object.entries(expected).every(([field, wanted]) => {
		const value = actual[field];
		const types = Object.keys(wanted);
		return (
			value &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			types.length === 1 &&
			Object.keys(value).length === 1 &&
			value[types[0]] === wanted[types[0]]
		);
	});
}

function bind(options) {
	let input;
	try {
		input = capturePlainData(options, ["bindings", "verifiedHandover"]);
	} catch {
		throw unavailable();
	}
	if (
		!activeLambda() ||
		Object.keys(input).sort().join(",") !== "bindings,verifiedHandover"
	)
		throw unavailable();
	let bindings;
	let verified;
	try {
		bindings = assertOperationalV2UnifiedWitnessBindings(input.bindings);
		verified = assertOperationalAuthorityHandoverClosed(input.verifiedHandover);
	} catch {
		throw unavailable();
	}
	const main = bindings.main;
	const dlq = bindings.dlq;
	const identity = bindings.identity;
	const payload = verified.payload;
	let signerDigest;
	try {
		signerDigest = createHash("sha256")
			.update(main.publicKey.export({ type: "spki", format: "der" }))
			.digest("hex");
	} catch {
		throw unavailable();
	}
	if (
		identity.table.account !== account ||
		identity.table.region !== region ||
		main.binding.storeId !== "main" ||
		dlq.envelope.payload.storeId !== "dlq" ||
		payload.storeId !== "main" ||
		payload.installationId !== identity.installationId ||
		payload.newGenerationId !== identity.generationId ||
		payload.newEpochId !== identity.epochId ||
		payload.newRootVersion !== identity.rootVersion ||
		payload.newSessionId !== dlq.binding.sessionId ||
		!sameDigest(payload.newMainBindingDigest, main.expectedBindingDigest) ||
		!sameDigest(payload.newDlqBindingDigest, dlq.expectedBindingDigest) ||
		!sameDigest(
			payload.newMainWitnessDigest,
			bindings.witnessPinsDigests.main,
		) ||
		!sameDigest(payload.newDlqWitnessDigest, bindings.witnessPinsDigests.dlq) ||
		!sameDigest(payload.newMainRootDigest, main.expectedAnchorDigest) ||
		!sameDigest(payload.newDlqRootDigest, dlq.expectedAnchorDigest) ||
		!sameDigest(verified.signerDigest, signerDigest) ||
		!sameTable(payload.table, identity.table) ||
		!sameTable(main.envelope.payload.table, identity.table) ||
		!sameTable(dlq.envelope.payload.table, identity.table)
	)
		throw unavailable();
	const recordBytes = operationalAuthorityGenerationRecordBytes(
		payload,
		true,
	).toString("utf8");
	const recordSha256 = createHash("sha256")
		.update(recordBytes, "utf8")
		.digest("hex");
	if (!sameDigest(recordSha256, payload.newGenerationRecordSha256))
		throw unavailable();
	const partition = `INSTALL#${identity.installationId}#STORE#main`;
	const generationKey = deepFreeze({
		pk: s(partition),
		sk: s(`GENV2#${identity.generationId}`),
	});
	const generationItem = deepFreeze({
		...generationKey,
		protocol: n("2"),
		record_bytes: s(recordBytes),
		record_sha256: s(recordSha256),
	});
	const generationCheck = deepFreeze({
		ConditionCheck: {
			TableName: identity.table.tableName,
			Key: generationKey,
			ConditionExpression:
				"protocol = :protocol AND record_bytes = :bytes AND record_sha256 = :digest",
			ExpressionAttributeValues: {
				":protocol": n("2"),
				":bytes": s(recordBytes),
				":digest": s(recordSha256),
			},
		},
	});
	const rootGuard = createOperationalFreshnessBindingGuard({
		identity: {
			table: identity.table.tableName,
			installationId: identity.installationId,
			storeId: "main",
			generationId: identity.generationId,
			epochId: identity.epochId,
		},
		rootVersion: identity.rootVersion,
		bindingDigest: main.expectedBindingDigest,
	});
	return Object.freeze({
		identity,
		generationItem,
		generationCheck,
		rootGuard,
		currentGenerationQuery: buildOperationalAuthorityCurrentGenerationV2Observation(input.verifiedHandover),
		verifiedHandover: input.verifiedHandover,
	});
}

export function createOperationalV2FreshnessBindingGuard(options) {
	const bound = bind(options);
	const ensure = () => {
		if (!activeLambda()) throw unavailable();
	};
	return Object.freeze({
		wrap(command) {
			ensure();
            // Exact, independently fixed additional query; generic read/write
            // root guards keep their existing one/two-item restrictions.
            if (command instanceof TransactGetItemsCommand && JSON.stringify(command.input) === JSON.stringify(bound.currentGenerationQuery)) {
              return Object.freeze({ command: new TransactGetItemsCommand(structuredClone(bound.currentGenerationQuery)), unwrap(response) {
                ensure();
                if (!matchesOperationalAuthorityCurrentGenerationV2Records(bound.verifiedHandover, response)) throw unavailable();
                return response;
              } });
            }
            if (command instanceof TransactGetItemsCommand && command.input?.TransactItems?.length === 7) {
              const sk = command.input.TransactItems[1]?.Get?.Key?.sk?.S;
              if (typeof sk !== 'string' || !sk.startsWith('OP#')) throw unavailable();
              const fixed = buildOperationalAuthorityCurrentGenerationPreparedV2Observation(bound.verifiedHandover, sk.slice(3));
              if (JSON.stringify(command.input) !== JSON.stringify(fixed)) throw unavailable();
              return Object.freeze({ command: new TransactGetItemsCommand(structuredClone(fixed)), unwrap(response) {
                ensure();
                if (response?.$metadata?.httpStatusCode !== 200 || !Array.isArray(response.Responses) || response.Responses.length !== 7 ||
                    !matchesOperationalAuthorityCurrentGenerationV2Records(bound.verifiedHandover, { $metadata: response.$metadata, Responses: [response.Responses[0], ...response.Responses.slice(2)] })) throw unavailable();
                return response;
              } });
            }
			let guarded;
			try {
				guarded = bound.rootGuard.wrap(command);
			} catch {
				throw unavailable();
			}
			if (guarded.command instanceof DescribeTableCommand) return guarded;
			if (guarded.command instanceof TransactWriteItemsCommand) {
				const params = structuredClone({
					...guarded.command.input,
					TransactItems: [
						...guarded.command.input.TransactItems,
						bound.generationCheck,
					],
				});
				delete params.ClientRequestToken;
				params.ClientRequestToken = createHash("sha256")
					.update(transactionDomain)
					.update(JSON.stringify(params))
					.digest("hex")
					.slice(0, 36);
				deepFreeze(params);
				return Object.freeze({
					command: new TransactWriteItemsCommand(params),
					unwrap(value) {
						ensure();
						return guarded.unwrap(value);
					},
				});
			}
			if (!(guarded.command instanceof TransactGetItemsCommand))
				throw unavailable();
			const params = structuredClone({
				...guarded.command.input,
				TransactItems: [
					...guarded.command.input.TransactItems,
					{
						Get: {
							TableName: bound.identity.table.tableName,
							Key: bound.generationCheck.ConditionCheck.Key,
						},
					},
				],
			});
			deepFreeze(params);
			return Object.freeze({
				command: new TransactGetItemsCommand(params),
				unwrap(response) {
					ensure();
					if (
						response?.$metadata?.httpStatusCode !== 200 ||
						!Array.isArray(response.Responses) ||
						response.Responses.length !== params.TransactItems.length
					)
						throw unavailable();
					const generation = response.Responses.at(-1);
					if (
						!generation ||
						Object.keys(generation).length !== 1 ||
						!exactItem(generation.Item, bound.generationItem)
					)
						throw unavailable();
					try {
						return guarded.unwrap({
							...response,
							Responses: response.Responses.slice(0, -1),
						});
					} catch {
						throw unavailable();
					}
				},
			});
		},
	});
}
