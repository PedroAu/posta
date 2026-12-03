import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createOperationalV2MediatorLambdaBootstrap } from "../server/intake/operational-v2-mediator-lambda-bootstrap.mjs";
import { createOperationalV2AuthorityFixture } from "./helpers/operational-v2-authority-fixture.mjs";

const previousEnvironment = Object.fromEntries(
	["NODE_ENV", "AWS_LAMBDA_FUNCTION_NAME"].map((name) => [
		name,
		process.env[name],
	]),
);
const previousFetch = globalThis.fetch;

before(() => {
	process.env.NODE_ENV = "production";
	process.env.AWS_LAMBDA_FUNCTION_NAME = "posta-v2-bootstrap-fixture";
});

after(() => {
	globalThis.fetch = previousFetch;
	for (const [name, value] of Object.entries(previousEnvironment)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

test("OperationalV2 bootstrap resolves real witness bindings and closes without AWS", async () => {
	const fixture = await createOperationalV2AuthorityFixture();
	globalThis.fetch = fixture.observerFetch;
	const bootstrap = await createOperationalV2MediatorLambdaBootstrap({
		artifacts: fixture.artifacts,
		environment: fixture.environment,
		verifiedHandover: fixture.verifiedHandover,
		timeoutMs: 1_000,
	});
	assert.equal(bootstrap.status().phase, "OperationalV2");
	assert.equal(bootstrap.status().identity.installationId, "install-v2");
	assert.equal(bootstrap.status().production, false);
	assert.equal(bootstrap.status().productionReady, false);
	assert.equal(bootstrap.status().authority.clean, false);
	const closed = await bootstrap.closeAndWait();
	assert.equal(closed.closed, true);
});

test("OperationalV2 bootstrap rejects unverified handover and invalid deadline before witness calls", async () => {
	const fixture = await createOperationalV2AuthorityFixture();
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		throw new Error("network must not be reached");
	};
	await assert.rejects(
		createOperationalV2MediatorLambdaBootstrap({
			artifacts: fixture.artifacts,
			environment: fixture.environment,
			verifiedHandover: {},
			timeoutMs: 1_000,
		}),
		/unavailable/,
	);
	await assert.rejects(
		createOperationalV2MediatorLambdaBootstrap({
			artifacts: fixture.artifacts,
			environment: fixture.environment,
			verifiedHandover: fixture.verifiedHandover,
			timeoutMs: 0,
		}),
		/unavailable/,
	);
	assert.equal(calls, 0);
});
