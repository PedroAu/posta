// 0.2.1 lote S2. Private composition of the policy 11 sender (Node side).
//
// Mirrors scripts/owner-ses-runtime.mjs, which stays byte-identical for the
// unsupervised release, with three deliberate differences:
// - no STS preflight: GetCallerIdentity needs an HTTP transport and this unit
//   has no network (PrivateNetwork=yes, AF_UNIX only);
// - no AWS SDK and no delivery core: the request is built and signed locally
//   (server/intake/owner-ses-signed-request.mjs);
// - the signed request goes to the separate TLS writer as one frame through
//   the production handoff port, never to a socket of this process.
// The outcome is always uncertain here. Only a correlated null providerId
// crosses FD34; the coordinator reconciles and never re-queues the attempt.
import { readFileSync } from "node:fs";
import {
	assertOwnerSesServiceChannel,
	assertOwnerSesServiceHandoff,
	closeOwnerSesChannel,
	runOwnerSesServiceLoop,
	waitForOwnerSesShutdown,
} from "../server/intake/operational-owner-ses-channel.mjs";
import {
	closeOwnerSesWriterHandoff,
	createOwnerSesWriterFirstWrite,
} from "../server/intake/operational-owner-ses-writer-handoff.mjs";
import {
	captureOwnerSesAttemptId,
	captureOwnerSesConfig,
	captureOwnerSesJob,
} from "../server/intake/owner-ses-contract.mjs";
import { buildOwnerSesSendEmailRequest } from "../server/intake/owner-ses-signed-request.mjs";
import { capturePlainData } from "../server/plain-data.mjs";

const unavailable = () => new Error("owner SES service unavailable");
const sendBudget = 12000;
const rejectRoute = 0x0200;
const interfaceUp = 0x1;
// Devices the kernel creates in every new namespace while ipip, ip_gre,
// ip_vti, sit or ip6_tunnel are loaded. Exact names only.
const fallbackTunnels = new Set([
	"tunl0",
	"gre0",
	"gretap0",
	"erspan0",
	"ip_vti0",
	"ip6_vti0",
	"sit0",
	"ip6tnl0",
	"ip6gre0",
]);

// Fail-closed startup self-check, before any credential use or handoff. The
// unit's network namespace must list `lo` and, beyond it, only the kernel
// fallback tunnels, each administratively down (IFF_UP clear in
// /sys/class/net/<name>/flags). The IPv4 main table must be empty and every
// IPv6 route must be the loopback host route or a reject route on `lo`.
// Anything else, an unreadable file or another platform refuses. `procNet`
// and `sysNet` exist only so tests can inject a namespace view; the entry
// never sets either.
export function assertOwnerSesNoNetwork(
	procNet = "/proc/self/net",
	sysNet = "/sys/class/net",
) {
	try {
		if (
			process.platform !== "linux" &&
			(procNet === "/proc/self/net" || sysNet === "/sys/class/net")
		)
			throw unavailable();
		const dev = readFileSync(procNet + "/dev", "ascii").split("\n");
		if (!/^Inter-\|/.test(dev[0] ?? "") || !/^ face \|/.test(dev[1] ?? ""))
			throw unavailable();
		const names = dev
			.slice(2)
			.filter((line) => line.trim())
			.map((line) => {
				const colon = line.indexOf(":");
				if (colon < 0) throw unavailable();
				return line.slice(0, colon).trim();
			});
		if (
			new Set(names).size !== names.length ||
			names.filter((name) => name === "lo").length !== 1
		)
			throw unavailable();
		for (const name of names) {
			if (name === "lo") continue;
			if (!fallbackTunnels.has(name)) throw unavailable();
			const flags = readFileSync(sysNet + "/" + name + "/flags", "ascii");
			if (!/^0x[0-9a-f]{1,8}\n?$/.test(flags)) throw unavailable();
			if (Number.parseInt(flags, 16) & interfaceUp) throw unavailable();
		}
		const ipv4 = readFileSync(procNet + "/route", "ascii").split("\n");
		if (
			!/^Iface\s+Destination\s+Gateway/.test(ipv4[0] ?? "") ||
			ipv4.slice(1).some((line) => line.trim())
		)
			throw unavailable();
		let ipv6 = "";
		try {
			ipv6 = readFileSync(procNet + "/ipv6_route", "ascii");
		} catch (error) {
			if (error?.code !== "ENOENT") throw error;
		}
		for (const line of ipv6.split("\n").filter((entry) => entry.trim())) {
			const fields = line.trim().split(/\s+/);
			if (
				fields.length !== 10 ||
				fields[9] !== "lo" ||
				!/^[0-9a-f]{8}$/.test(fields[8])
			)
				throw unavailable();
			const loopback = fields[0] === "0".repeat(31) + "1" && fields[1] === "80";
			if (!loopback && !(Number.parseInt(fields[8], 16) & rejectRoute))
				throw unavailable();
		}
	} catch {
		throw unavailable();
	}
	return true;
}

// Same acceptance rules as the unsupervised runtime.
function captureTemporaryCredentials(input) {
	const keys = ["accessKeyId", "secretAccessKey", "sessionToken", "expiration"];
	const data = capturePlainData(input, keys);
	if (
		!keys.every((key) => typeof data[key] === "string") ||
		!/^ASIA[A-Z0-9]{16}$/.test(data.accessKeyId) ||
		!/^[A-Za-z0-9/+=]{40}$/.test(data.secretAccessKey) ||
		!/^[A-Za-z0-9/+=]{1,8192}$/.test(data.sessionToken) ||
		!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(data.expiration)
	)
		throw unavailable();
	const expires = Date.parse(data.expiration);
	const now = Date.now();
	const started = performance.now();
	const canonical = data.expiration.includes(".")
		? data.expiration
		: data.expiration.slice(0, -1) + ".000Z";
	if (
		!Number.isSafeInteger(expires) ||
		new Date(expires).toISOString() !== canonical
	)
		throw unavailable();
	function assertValid() {
		const wall = Date.now(),
			elapsed = performance.now() - started;
		if (
			elapsed < 0 ||
			wall < now ||
			Math.max(wall, now + elapsed) + sendBudget >= expires
		)
			throw unavailable();
	}
	assertValid();
	return Object.freeze({ assertValid, data: Object.freeze({ ...data }) });
}

const runtimes = new WeakSet();
export async function runOwnerSesRuntimeV11(
	channel,
	material,
	port,
	signal,
	procNet,
	sysNet,
) {
	if (!channel || typeof channel !== "object" || runtimes.has(channel))
		throw unavailable();
	runtimes.add(channel);
	try {
		try {
			await runOnce(channel, material, port, signal, procNet, sysNet);
		} finally {
			await waitForOwnerSesShutdown(channel, signal);
		}
	} catch {
		throw unavailable();
	} finally {
		try {
			closeOwnerSesChannel(channel);
		} finally {
			closeOwnerSesWriterHandoff(port);
		}
	}
}

async function runOnce(channel, material, port, signal, procNet, sysNet) {
	let writer;
	try {
		assertOwnerSesNoNetwork(procNet, sysNet);
		const config = captureOwnerSesConfig(material.config);
		assertOwnerSesServiceChannel(channel, config);
		const { diagnostics: policy } = config;
		const { assertValid, data: credentials } = captureTemporaryCredentials(
			material.credentials,
		);
		signal.throwIfAborted();
		// The FD34 permit authorizes serialization. The writer still asks the
		// coordinator for a fresh observation under the arbitration lock.
		let permit,
			consumed = false;
		writer = createOwnerSesWriterFirstWrite(port, () => {
			if (!permit || !consumed) throw unavailable();
			assertValid();
			signal.throwIfAborted();
			assertOwnerSesServiceHandoff(channel, config);
			return permit;
		});
		await runOwnerSesServiceLoop(channel, async (job, id) => {
			if (permit || consumed) throw unavailable();
			const captured = captureOwnerSesJob(job, config);
			const attempt = captureOwnerSesAttemptId(id);
			assertValid();
			signal.throwIfAborted();
			permit = Object.freeze({
				installationId: policy.installationId,
				generationId: policy.generationId,
				epochId: policy.epochId,
				attemptId: attempt,
				jobId: captured.id,
			});
			let request;
			try {
				// Same gate as delivery-core in SES mode: internal tests to the owner only.
				if (
					captured.mode !== "ses-test" ||
					captured.email !== policy.ownerEmail
				)
					throw unavailable();
				consumed = true;
				request = buildOwnerSesSendEmailRequest({
					region: policy.region,
					credentials,
					owner: policy.ownerEmail,
					sender: policy.sender,
					configurationSet: policy.configurationSet,
					appUrl: policy.appUrl,
					job: captured,
					attemptId: attempt,
					now: new Date(),
				});
				// Synchronous: no await between the last authorization check and the frame.
				writer.handOff(request, { abortSignal: signal });
			} finally {
				request?.fill(0);
				permit = undefined;
			}
		});
	} finally {
		writer?.destroy();
	}
}
