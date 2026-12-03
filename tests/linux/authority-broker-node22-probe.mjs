import assert from "node:assert/strict";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { createOperationalAuthorityBrokerClient } from "/opt/posta/libexec/operational-authority-broker-client.mjs";

const phase = readFileSync(
	"/run/posta-authority-broker-fixture/phase",
	"ascii",
).trim();
assert.match(phase, /^(?:happy|timeout|observe)$/);
const output = `/run/posta-authority-broker-node22-fixture/${phase}.json`;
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

assert.match(process.version, /^v22\./);
const runtimeParts = process.versions.node.split(".").map(Number);
const releaseRuntimeEligible =
	runtimeParts[0] === 22 &&
	(runtimeParts[1] > 23 || (runtimeParts[1] === 23 && runtimeParts[2] >= 5));
assert.equal(process.argv.length, 2);
assert.equal(process.env.NODE_ENV, "production");
assert.equal(process.env.POSTA_INTAKE_ROLE, "coordinator");
assert.equal(process.env.POSTA_INTAKE_AUTHORITY_BROKER_CLIENT, "1");
for (const name of Object.keys(process.env))
	assert.doesNotMatch(name, /^(?:AWS_|SES_|SQS_|SEND_ENABLED$|TEST_SEND_ENABLED$|EMAIL_PROVIDER$)/);

for (const name of [
	"posta-intake-authority-broker-config",
	"posta-intake-authority-broker-key",
	"posta-intake-authority-broker-peer-sha256",
]) {
	const edge = lstatSync(`/run/credentials/posta-intake-coordinator.service/${name}`);
	assert.equal(edge.isFile(), true, name);
	assert.equal(edge.uid, process.geteuid(), `${name}:uid`);
	assert.equal(edge.gid, 0, `${name}:root-gid`);
	assert.equal(edge.mode & 0o777, 0o400, `${name}:mode`);
	assert.equal(edge.nlink, 1, `${name}:nlink`);
}

function closed(result) {
	for (const gate of falseGates) assert.equal(result[gate], false, gate);
}

const client = createOperationalAuthorityBrokerClient();
let evidence;
if (phase === "happy") {
	const reserved = await client.reserve("functional-operation", "0", "a".repeat(64));
	assert.equal(reserved.remoteState, "RESERVED");
	closed(reserved);
	const confirmed = await client.confirm(
		"functional-operation",
		"0",
		"a".repeat(64),
		"1",
		"b".repeat(64),
	);
	assert.equal(confirmed.remoteState, "CONFIRMED");
	closed(confirmed);
	evidence = {
		reserveConfirmed: true,
		confirmConfirmed: true,
		frameCredentialsAuthenticated: true,
	};
} else if (phase === "timeout") {
	const uncertain = await client.reserve("lost-response-operation", "1", "b".repeat(64));
	assert.equal(uncertain.remoteState, "UNCERTAIN");
	assert.equal(uncertain.reason, "TRANSPORT_UNKNOWN");
	closed(uncertain);
	assert.equal(client.status().uncertain, true);
	assert.throws(
		() => client.reserve("forbidden-redispatch", "1", "b".repeat(64)),
		/unavailable/,
	);
	evidence = {
		transportUnknown: true,
		uncertainLatched: true,
		redispatchBlocked: true,
		timeoutBeforeDispatch: true,
		frameCredentialsAuthenticated: false,
	};
} else {
	const observed = await client.observeReserve(
		"lost-response-operation",
		"1",
		"b".repeat(64),
	);
	assert.equal(observed.remoteState, "ABSENT");
	assert.equal(observed.reason, "OPERATION_ABSENT");
	closed(observed);
	evidence = {
		explicitObserve: true,
		observedRemoteState: "ABSENT",
		absenceRemainsClosed: true,
		frameCredentialsAuthenticated: true,
	};
}
const closedState = await client.closeAndWait();
closed(closedState);

writeFileSync(output, `${JSON.stringify({
	phase,
	node22: true,
	nodeVersion: process.version,
	releaseRuntimeEligible,
	productionClient: true,
	...evidence,
	authorityCurrent: false,
	authorityHeadVerified: false,
	recoveryValidated: false,
	admission: false,
	ack: false,
	deletePermitted: false,
	retryPermitted: false,
	send: false,
	productionReady: false,
})}\n`, { mode: 0o600, flag: "wx" });
