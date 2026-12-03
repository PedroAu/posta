import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const directory = "infra/aws/candidates/authority-observed-egress";
const read = (name) => readFileSync(`${directory}/${name}`, "utf8");
const property = (unit, name) =>
	unit
		.split(/\r?\n/)
		.filter((line) => line.startsWith(`${name}=`))
		.map((line) => line.slice(name.length + 1));
const active = (unit) =>
	unit
		.split(/\r?\n/)
		.filter((line) => line && !line.startsWith("#"))
		.join("\n");

test("authority observer egress has one fixed Unix socket and no destination input", () => {
	const socket = read("posta-authority-egress.socket");
	assert.deepEqual(property(socket, "ListenStream"), [
		"/run/posta-authority-egress/dial.sock",
	]);
	assert.deepEqual(property(socket, "SocketUser"), [
		"posta-authority-observer",
	]);
	assert.deepEqual(property(socket, "SocketMode"), ["0600"]);
	assert.equal(active(socket).includes("[Install]"), false);
	assert.deepEqual(property(socket, "PartOf"), [
		"posta-authority-observed-closed.target",
	]);
	assert.match(socket, /# Manual only; no \[Install\]\./);
});

test("dialer owns network but no credentials, data or ambient capability", () => {
	const unit = read("posta-authority-egress-dialer.service");
	assert.deepEqual(property(unit, "User"), ["posta-authority-egress-dialer"]);
	assert.deepEqual(property(unit, "PrivateNetwork"), ["no"]);
	assert.deepEqual(property(unit, "RestrictAddressFamilies"), [
		"AF_UNIX AF_INET AF_INET6",
	]);
	assert.deepEqual(property(unit, "CapabilityBoundingSet"), [""]);
	assert.deepEqual(property(unit, "AmbientCapabilities"), [""]);
	assert.match(
		property(unit, "InaccessiblePaths")[0],
		/\/etc\/posta\/credentials/,
	);
	assert.match(property(unit, "UnsetEnvironment")[0], /CREDENTIALS_DIRECTORY/);
	assert.equal(/LoadCredential/.test(unit), false);
	assert.equal(
		/AWS_|SES_|SQS_|SEND_ENABLED/.test(property(unit, "ExecStart")[0]),
		false,
	);
	assert.deepEqual(property(unit, "Restart"), ["no"]);
	assert.deepEqual(property(unit, "PartOf"), [
		"posta-authority-observed-closed.target",
	]);
});

test("guard is the only root NET_ADMIN component and resolves through AF_UNIX", () => {
	const unit = read("posta-authority-egress-guard.service");
	assert.deepEqual(property(unit, "User"), ["root"]);
	assert.deepEqual(property(unit, "CapabilityBoundingSet"), ["CAP_NET_ADMIN"]);
	assert.deepEqual(property(unit, "AmbientCapabilities"), [""]);
	assert.deepEqual(property(unit, "RestrictAddressFamilies"), [
		"AF_UNIX AF_NETLINK",
	]);
	assert.deepEqual(property(unit, "Restart"), ["no"]);
	assert.deepEqual(property(unit, "Type"), ["notify"]);
	assert.deepEqual(property(unit, "NotifyAccess"), ["main"]);
	assert.deepEqual(property(unit, "WatchdogSec"), ["30s"]);
	assert.deepEqual(property(unit, "TimeoutStopSec"), ["10s"]);
	assert.deepEqual(property(unit, "ExecStopPost"), [
		"/opt/posta/releases/authority-observed-closed-v1/bin/python3 -I -B /opt/posta/releases/authority-observed-closed-v1/scripts/posta-authority-egress-guard.py --cleanup",
	]);
	assert.deepEqual(property(unit, "PartOf"), [
		"posta-authority-observed-closed.target",
	]);
	assert.match(
		property(unit, "ReadOnlyPaths")[0],
		/\/etc\/posta\/authority-egress\.json/,
	);
	assert.match(property(unit, "InaccessiblePaths")[0], /\/opt\/posta\/data/);
});

test("candidate config fixes FQDN, TCP 443 and bounded refresh", () => {
	const value = JSON.parse(read("authority-egress.example.json"));
	assert.deepEqual(value, {
		elementTtlSeconds: 30,
		fqdn: "autoridade-posta.rhcursos.com.br",
		port: 443,
		refreshSeconds: 10,
		version: 1,
	});
});
