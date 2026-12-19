// 0.2.1 lote S2. The policy 11 sender builds and signs its single SES
// SendEmail request without the AWS SDK: the SDK client always carries a
// default HTTP handler (node:http/https/http2) on its import graph, and this
// process must hold no network module. Only node:crypto is used here.
//
// The payload mirrors the shared delivery core field by field. The request is
// HTTP/1.1 with `Connection: close`, the framing the TLS writer accepts
// (scripts/posta_owner_ses_tls_writer.py parse_handoff).
import { createHash, createHmac } from "node:crypto";

const unavailable = () => new Error("owner SES request unavailable");
const path = "/v2/email/outbound-emails";
const uuid =
	/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const printable = /^[\x20-\x7e]+$/;
// Same bounds as the lab serializer and the writer (MAX_REQUEST).
export const ownerSesBodyLimit = 8192;
export const ownerSesRequestLimit = 16384;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// SigV4 key derivation with Buffers only, so every intermediate key,
// including 'AWS4' + secret, is zeroed after use. The secret itself arrives as
// an immutable JS string and cannot be wiped here.
function signingKey(secret, day, region) {
	let key = Buffer.concat([
		Buffer.from("AWS4", "ascii"),
		Buffer.from(secret, "ascii"),
	]);
	for (const part of [day, region, "ses", "aws4_request"]) {
		const next = createHmac("sha256", key).update(part, "utf8").digest();
		key.fill(0);
		key = next;
	}
	return key;
}

function amzDate(now) {
	if (!(now instanceof Date) || !Number.isFinite(now.getTime()))
		throw unavailable();
	return now
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d{3}Z$/, "Z");
}

function payload({ owner, sender, configurationSet, appUrl, job, attemptId }) {
	// Internal tests only: the owner is the single admissible recipient.
	if (
		typeof owner !== "string" ||
		!printable.test(owner) ||
		job?.email !== owner ||
		typeof sender !== "string" ||
		!printable.test(sender) ||
		typeof appUrl !== "string" ||
		!printable.test(appUrl) ||
		(configurationSet !== undefined &&
			(typeof configurationSet !== "string" ||
				!printable.test(configurationSet))) ||
		!job ||
		typeof job !== "object" ||
		job.mode !== "ses-test" ||
		typeof job.email !== "string" ||
		typeof job.id !== "string" ||
		typeof job.token !== "string" ||
		typeof job.subject !== "string" ||
		typeof job.html !== "string" ||
		typeof job.sender !== "string" ||
		(job.reply_to !== undefined &&
			job.reply_to !== null &&
			typeof job.reply_to !== "string") ||
		typeof attemptId !== "string" ||
		!uuid.test(attemptId)
	)
		throw unavailable();
	let address;
	try {
		address = JSON.parse(job.sender).address;
	} catch {
		throw unavailable();
	}
	if (address !== sender) throw unavailable();
	const base = appUrl.replace(/\/$/, "");
	return {
		FromEmailAddress: sender,
		Destination: { ToAddresses: [owner] },
		ReplyToAddresses: job.reply_to ? [job.reply_to] : undefined,
		ConfigurationSetName: configurationSet,
		EmailTags: [
			{ Name: "posta_job", Value: job.id },
			{ Name: "posta_attempt", Value: attemptId },
		],
		Content: {
			Simple: {
				Subject: { Data: job.subject, Charset: "UTF-8" },
				Body: { Html: { Data: job.html, Charset: "UTF-8" } },
				Headers: [
					{
						Name: "List-Unsubscribe",
						Value: "<" + base + "/u/" + job.token + "/one-click>",
					},
					{
						Name: "List-Unsubscribe-Post",
						Value: "List-Unsubscribe=One-Click",
					},
				],
			},
		},
	};
}

// Returns the complete HTTP/1.1 request bytes. The caller zeroes them.
export function buildOwnerSesSendEmailRequest({
	region,
	credentials,
	owner,
	sender,
	configurationSet,
	appUrl,
	job,
	attemptId,
	now,
}) {
	if (
		typeof region !== "string" ||
		!/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(region) ||
		!credentials ||
		typeof credentials.accessKeyId !== "string" ||
		!/^[A-Z0-9]{16,128}$/.test(credentials.accessKeyId) ||
		typeof credentials.secretAccessKey !== "string" ||
		!/^[A-Za-z0-9/+=]{40}$/.test(credentials.secretAccessKey) ||
		typeof credentials.sessionToken !== "string" ||
		!/^[A-Za-z0-9/+=]{1,8192}$/.test(credentials.sessionToken)
	) {
		throw unavailable();
	}
	const date = amzDate(now);
	const host = "email." + region + ".amazonaws.com";
	const body = Buffer.from(
		JSON.stringify(
			payload({ owner, sender, configurationSet, appUrl, job, attemptId }),
		),
		"utf8",
	);
	try {
		if (!body.length || body.length > ownerSesBodyLimit) throw unavailable();
		// Same signed set as the SDK client, minus its SDK-telemetry headers.
		const payloadHash = sha256(body);
		const signed = [
			["content-length", String(body.length)],
			["content-type", "application/json"],
			["host", host],
			["x-amz-content-sha256", payloadHash],
			["x-amz-date", date],
			["x-amz-security-token", credentials.sessionToken],
		];
		const names = signed.map(([name]) => name).join(";");
		const canonical = [
			"POST",
			path,
			"",
			signed.map(([name, value]) => name + ":" + value + "\n").join(""),
			names,
			payloadHash,
		].join("\n");
		const scope = date.slice(0, 8) + "/" + region + "/ses/aws4_request";
		const key = signingKey(
			credentials.secretAccessKey,
			date.slice(0, 8),
			region,
		);
		const signature = createHmac("sha256", key)
			.update(
				["AWS4-HMAC-SHA256", date, scope, sha256(canonical)].join("\n"),
				"utf8",
			)
			.digest("hex");
		key.fill(0);
		const headers = [
			["host", host],
			["content-type", "application/json"],
			["content-length", String(body.length)],
			["x-amz-content-sha256", payloadHash],
			["x-amz-date", date],
			["x-amz-security-token", credentials.sessionToken],
			[
				"authorization",
				"AWS4-HMAC-SHA256 Credential=" +
					credentials.accessKeyId +
					"/" +
					scope +
					", SignedHeaders=" +
					names +
					", Signature=" +
					signature,
			],
			["connection", "close"],
		];
		if (!headers.every(([, value]) => printable.test(value)))
			throw unavailable();
		const prefix = [
			"POST " + path + " HTTP/1.1",
			...headers.map(([name, value]) => name + ": " + value),
			"",
			"",
		].join("\r\n");
		const bytes = Buffer.concat([Buffer.from(prefix, "ascii"), body]);
		if (bytes.length > ownerSesRequestLimit) {
			bytes.fill(0);
			throw unavailable();
		}
		return bytes;
	} finally {
		body.fill(0);
	}
}
