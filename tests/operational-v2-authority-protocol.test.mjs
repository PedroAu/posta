import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
	buildOperationalV2AuthorityRequest,
	buildOperationalV2AuthorityResponse,
	captureOperationalV2AuthorityRequest,
	captureOperationalV2AuthorityResponse,
	deriveOperationalV2AuthorityIdentity,
	isOperationalV2AuthorityMutation,
	operationalV2AuthorityRequestSigningBytes,
} from "../server/intake/operational-v2-authority-protocol.mjs";
import { createOperationalV2AuthorityFixture } from "./helpers/operational-v2-authority-fixture.mjs";

const previousEnvironment = Object.freeze({
	NODE_ENV: process.env.NODE_ENV,
	AWS_LAMBDA_FUNCTION_NAME: process.env.AWS_LAMBDA_FUNCTION_NAME,
});

before(() => {
	process.env.NODE_ENV = "production";
	process.env.AWS_LAMBDA_FUNCTION_NAME = "posta-v2-protocol-fixture";
});

after(() => {
	for (const [name, value] of Object.entries(previousEnvironment)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

async function fixture() {
	return createOperationalV2AuthorityFixture();
}

test("V2 authority request and response preserve the real core contract", async () => {
	const f = await fixture();
	const identity = deriveOperationalV2AuthorityIdentity(f);
	const payload = {
		operationId: "operation-v2",
		operationType: "nonce",
		expectedVersion: f.verifiedHandover.payload.newGenesis.version,
		previousCommitment: f.verifiedHandover.payload.newGenesis.commitment,
		previousPosition: f.verifiedHandover.payload.newGenesis.position,
	};
	const request = buildOperationalV2AuthorityRequest({
		method: "reserve",
		identity,
		payload,
		requestId: "11111111-1111-4111-8111-111111111111",
	});
	assert.deepEqual(
		captureOperationalV2AuthorityRequest("reserve", request),
		request,
	);
	const body = JSON.stringify(request);
	const response = buildOperationalV2AuthorityResponse(
		"reserve",
		request,
		body,
		{
			transport: "RESPONSE_RECEIVED",
			remoteState: "UNCERTAIN",
			clean: false,
			admission: false,
			ack: false,
		},
	);
	assert.deepEqual(
		captureOperationalV2AuthorityResponse("reserve", request, body, response),
		response,
	);
	assert.equal(isOperationalV2AuthorityMutation("reserve"), true);
	assert.equal(isOperationalV2AuthorityMutation("observe"), false);
	assert.equal(response.result.admission, false);
	assert.throws(
		() =>
			buildOperationalV2AuthorityResponse("reserve", request, body, {
				transport: "RESPONSE_RECEIVED",
				remoteState: "CONFIRMED",
				clean: false,
				admission: false,
				ack: false,
			}),
		/unavailable$/,
	);
	assert.throws(
		() =>
			buildOperationalV2AuthorityRequest({
				method: "reserve",
				identity: captureOperationalV2AuthorityRequest("reserve", request)
					.identity,
				payload,
			}),
		/unavailable$/,
	);
});

test("V2 uses confirmation payloads only for the core methods that accept them", async () => {
	const f = await fixture();
	const identity = deriveOperationalV2AuthorityIdentity(f);
	const base = {
		operationId: "operation-v2",
		operationType: "nonce",
		expectedVersion: f.verifiedHandover.payload.newGenesis.version,
		previousCommitment: f.verifiedHandover.payload.newGenesis.commitment,
		previousPosition: f.verifiedHandover.payload.newGenesis.position,
	};
	const request = buildOperationalV2AuthorityRequest({
		method: "confirm",
		identity,
		payload: { ...base, position: "1", nextCommitment: "b".repeat(64) },
	});
	assert.equal(request.payload.position, "1");
	assert.throws(
		() =>
			buildOperationalV2AuthorityRequest({
				method: "reserve",
				identity,
				payload: request.payload,
			}),
		/ unavailable$/,
	);
	assert.throws(
		() =>
			buildOperationalV2AuthorityResponse(
				"confirm",
				request,
				JSON.stringify(request),
				{
					transport: "RESPONSE_RECEIVED",
					remoteState: "CONFIRMED",
					clean: false,
					admission: true,
					ack: false,
				},
			),
		/ unavailable$/,
	);
});

test("response binding and V2 signing bytes reject replay or route changes", async () => {
	const f = await fixture();
	const identity = deriveOperationalV2AuthorityIdentity(f);
	const request = buildOperationalV2AuthorityRequest({
		method: "discoverPrepared",
		identity,
		payload: {},
		requestId: "22222222-2222-4222-8222-222222222222",
	});
	const body = JSON.stringify(request);
	const response = buildOperationalV2AuthorityResponse(
		"discoverPrepared",
		request,
		body,
		{
			transport: "RESPONSE_RECEIVED",
			remoteState: "UNCERTAIN",
			clean: false,
			admission: false,
			ack: false,
		},
	);
	assert.throws(
		() =>
			captureOperationalV2AuthorityResponse(
				"discoverPrepared",
				request,
				body + " ",
				response,
			),
		/ unavailable$/,
	);
	assert.throws(
		() =>
			buildOperationalV2AuthorityResponse(
				"discoverPrepared",
				request,
				JSON.stringify({
					...request,
					requestId: "33333333-3333-4333-8333-333333333333",
				}),
				response.result,
			),
		/ unavailable$/,
	);
	assert.throws(
		() =>
			operationalV2AuthorityRequestSigningBytes(
				"abcde",
				"/v1/authority/observe",
				body,
			),
		/ unavailable$/,
	);
	assert.notDeepEqual(
		operationalV2AuthorityRequestSigningBytes(
			"abcde",
			"/v2/authority/observe",
			body,
		),
		operationalV2AuthorityRequestSigningBytes(
			"abcde",
			"/v2/authority/observeHead",
			body,
		),
	);
	assert.throws(
		() =>
			deriveOperationalV2AuthorityIdentity({
				bindings: f.bindings,
				verifiedHandover: {},
			}),
		/ unavailable$/,
	);
	assert.throws(
		() =>
			buildOperationalV2AuthorityRequest({
				method: "reserve",
				identity,
				payload: {
					operationId: "operation:colon",
					operationType: "nonce",
					expectedVersion: (1n << 64n).toString(),
					previousCommitment: "a".repeat(64),
					previousPosition: "0",
				},
			}),
		/unavailable$/,
	);
	assert.throws(
		() =>
			buildOperationalV2AuthorityResponse("discoverPrepared", request, body, {
				transport: "RESPONSE_RECEIVED",
				remoteState: "PREPARED",
				clean: false,
				admission: false,
				ack: false,
			}),
		/unavailable$/,
	);
	assert.throws(
		() =>
			buildOperationalV2AuthorityResponse("discoverPrepared", request, body, {
				transport: "UNKNOWN",
				remoteState: "UNCERTAIN",
				clean: false,
				admission: false,
				ack: false,
				operation: {
					operationId: "operation-v2",
					operationType: "nonce",
					expectedVersion: "0",
					previousCommitment: "a".repeat(64),
					previousPosition: "0",
				},
			}),
		/unavailable$/,
	);
	const headRequest = buildOperationalV2AuthorityRequest({
		method: "observeHead",
		identity,
		payload: {
			expectedVersion: "0",
			previousPosition: "0",
			previousCommitment: "a".repeat(64),
		},
	});
	const headBody = JSON.stringify(headRequest);
	assert.doesNotThrow(() =>
		buildOperationalV2AuthorityResponse("observeHead", headRequest, headBody, {
			transport: "RESPONSE_RECEIVED",
			remoteState: "CONFIRMED",
			clean: false,
			admission: false,
			ack: false,
		}),
	);
});

test("V2 owner-test operations bind only the two exact phases through recovery", async () => {
	const f = await fixture();
	const identity = deriveOperationalV2AuthorityIdentity(f);
	const genesis = f.verifiedHandover.payload.newGenesis;
	const base = {
		operationId: "owner-operation",
		expectedVersion: genesis.version,
		previousCommitment: genesis.commitment,
		previousPosition: genesis.position,
	};
	for (const operationType of ["owner-test-prepare", "owner-test-finish"]) {
		const start = { ...base, operationType };
		const finish = { ...start, position: "1", nextCommitment: "b".repeat(64) };
		for (const method of ["reserve", "observe", "claimCancellation", "confirm", "finalizeCancellation"]) {
			const payload = ["confirm", "finalizeCancellation"].includes(method) ? finish : start;
			const request = buildOperationalV2AuthorityRequest({ method, identity, payload });
			assert.deepEqual(captureOperationalV2AuthorityRequest(method, request).payload, payload);
		}
	}
	for (const operationType of ["owner-test-send", "cancel-owner-test-finish", "owner-test-prepare-extra"]) {
		assert.throws(() => buildOperationalV2AuthorityRequest({
			method: "reserve", identity, payload: { ...base, operationType },
		}));
	}
});
