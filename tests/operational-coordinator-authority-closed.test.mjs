import assert from "node:assert/strict";
import test from "node:test";
import { createOperationalCoordinatorAuthorityClosed } from "../server/intake/operational-coordinator-authority-closed.mjs";
import { createOperationalCoordinatorAuthorityClosedFixture } from "../server/intake/operational-coordinator-authority-closed-engine.mjs";

const previous = {
	NODE_ENV: process.env.NODE_ENV,
	POSTA_TEST_SLICE: process.env.POSTA_TEST_SLICE,
	AWS_LAMBDA_FUNCTION_NAME: process.env.AWS_LAMBDA_FUNCTION_NAME,
};

const falseGates = [
	"authorityCurrent",
	"authorityHeadVerified",
	"recoveryValidated",
	"clean",
	"admission",
	"ack",
	"deletePermitted",
	"retryPermitted",
	"send",
	"productionReady",
];

test.before(() => {
	process.env.NODE_ENV = "test";
	process.env.POSTA_TEST_SLICE = "1";
	delete process.env.AWS_LAMBDA_FUNCTION_NAME;
});

test.after(() => {
	for (const [name, value] of Object.entries(previous)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

function fixture() {
	let contextClosed = false;
	let brokerClosed = false;
	const context = {
		status: () => ({ closed: contextClosed, uncertain: false }),
		close: () => {
			contextClosed = true;
			return { closed: true };
		},
	};
	const broker = {
		status: () => ({ closed: brokerClosed, uncertain: false, pending: 0 }),
		closeAndWait: async () => {
			brokerClosed = true;
			return { closed: true };
		},
	};
	return { context, broker, state: () => ({ contextClosed, brokerClosed }) };
}

test("production surface is one zero-argument export and fails closed here", async () => {
	assert.deepEqual(
		Object.keys(
			await import(
				"../server/intake/operational-coordinator-authority-closed.mjs"
			),
		),
		["createOperationalCoordinatorAuthorityClosed"],
	);
	await assert.rejects(
		createOperationalCoordinatorAuthorityClosed(),
		/unavailable/,
	);
	await assert.rejects(
		createOperationalCoordinatorAuthorityClosed("unexpected"),
		/unavailable/,
	);
});

test("fixture composition exposes only status/close, never issues operations, and closes both sides", async () => {
	const f = fixture();
	const composition = createOperationalCoordinatorAuthorityClosedFixture({
		context: f.context,
		broker: f.broker,
	});
	assert.deepEqual(Object.keys(composition).sort(), ["closeAndWait", "status"]);
	const before = composition.status();
	assert.equal(before.operationsIssued, false);
	for (const gate of falseGates) assert.equal(before[gate], false, gate);
	assert.equal("context" in composition, false);
	assert.equal("broker" in composition, false);
	assert.deepEqual(f.state(), { contextClosed: false, brokerClosed: false });
	const stopped = await composition.closeAndWait();
	assert.equal(
		stopped.phase,
		"OPERATIONAL_COORDINATOR_AUTHORITY_CLOSED_STOPPED",
	);
	assert.deepEqual(f.state(), { contextClosed: true, brokerClosed: true });
	assert.equal((await composition.closeAndWait()).phase, stopped.phase);
});

test("shutdown failure closes both sides and remains visibly uncertain", async () => {
	const f = fixture();
	let contextCloseCalls = 0;
	let brokerCloseCalls = 0;
	f.context.close = () => {
		contextCloseCalls += 1;
		throw new Error("context close failed");
	};
	f.broker.closeAndWait = async () => {
		brokerCloseCalls += 1;
		throw new Error("broker close failed");
	};
	const composition = createOperationalCoordinatorAuthorityClosedFixture({
		context: f.context,
		broker: f.broker,
	});
	const stopped = await composition.closeAndWait();
	assert.equal(
		stopped.phase,
		"OPERATIONAL_COORDINATOR_AUTHORITY_CLOSED_UNCERTAIN",
	);
	assert.equal(stopped.uncertain, true);
	assert.equal(contextCloseCalls, 1);
	assert.equal(brokerCloseCalls, 1);
	assert.equal((await composition.closeAndWait()).uncertain, true);
});

test("pre-existing uncertainty is preserved by a successful shutdown", async () => {
	const f = fixture();
	let uncertain = false;
	f.context.status = () => ({ closed: false, uncertain });
	f.broker.status = () => ({ closed: false, uncertain: false, pending: 0 });
	const composition = createOperationalCoordinatorAuthorityClosedFixture({
		context: f.context,
		broker: f.broker,
	});
	uncertain = true;
	assert.equal((await composition.closeAndWait()).uncertain, true);
});

test("fixture rejects malformed dependencies and mutation-shaped input", () => {
	assert.throws(
		() =>
			createOperationalCoordinatorAuthorityClosedFixture({
				context: {},
				broker: {},
			}),
		/unavailable/,
	);
	assert.throws(
		() =>
			createOperationalCoordinatorAuthorityClosedFixture(
				{ context: fixture().context, broker: fixture().broker },
				"extra",
			),
		/unavailable/,
	);
});
