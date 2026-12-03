import { createHash } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import { findSessionUser } from "../session-identity.mjs";
import {
	consentOperationPayloadHash,
	inspectConsentOperation,
} from "../consent-operations.mjs";

// Same conservative email syntax as the configured-owner HTTP boundary.
// Keep the restricted coordinator bundle free of schema-library codegen.
const ownerEmail =
	/^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$/;
const uuid =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const identifier = /^[A-Za-z0-9._:-]{1,128}$/;
export const consentDomainFailure = (status) =>
	Object.assign(new Error("Operação indisponível."), { status });
const exact = (value, fields) => {
	const data = capturePlainData(value, fields);
	if (Object.keys(data).length !== fields.length)
		throw consentDomainFailure(400);
	return data;
};
export function validOperationalOwnerEmail(value) {
	return (
		typeof value === "string" &&
		value === value.trim().toLowerCase() &&
		ownerEmail.test(value)
	);
}
function captureConsentRequest(value) {
	const request = exact(value, [
		"operation",
		"operationId",
		"session",
		"payload",
	]);
	if (
		!["consent.submit", "consent.inspect", "consent.close"].includes(
			request.operation,
		) ||
		typeof request.operationId !== "string" ||
		!uuid.test(request.operationId) ||
		typeof request.session !== "string" ||
		Buffer.byteLength(request.session) > 4096
	)
		throw consentDomainFailure(400);
	const submit = request.operation === "consent.submit";
	const payload = {
		...exact(
			request.payload,
			submit
				? ["contact", "purpose", "evidence", "consentConfirmed"]
				: ["contact"],
		),
	};
	if (typeof payload.contact !== "string" || !identifier.test(payload.contact))
		throw consentDomainFailure(400);
	if (submit) {
		if (
			typeof payload.purpose !== "string" ||
			!identifier.test(payload.purpose) ||
			typeof payload.evidence !== "string" ||
			payload.consentConfirmed !== true
		)
			throw consentDomainFailure(400);
		payload.evidence = payload.evidence.trim();
		if (!payload.evidence || Buffer.byteLength(payload.evidence) > 2048)
			throw consentDomainFailure(400);
	}
	return Object.freeze({ ...request, payload: Object.freeze(payload) });
}
export function authorizeOperationalConsentRequest(db, anchor, request) {
	if (!validOperationalOwnerEmail(anchor.ownerEmail))
		throw consentDomainFailure(503);
	const user = findSessionUser(db, request.session, Date.now());
	if (!user) throw consentDomainFailure(401);
	if (
		user.demo ||
		typeof user.email !== "string" ||
		user.email.toLowerCase() !== anchor.ownerEmail ||
		user.tenant !== anchor.tenantId
	)
		throw consentDomainFailure(403);
	const args = {
		...request.payload,
		operationId: request.operationId,
		tenant: user.tenant,
		actor: user.id,
	};
	const result = inspectConsentOperation(db, args);
	if (
		request.operation === "consent.submit" &&
		result.state !== "absent" &&
		result.state !== "closed"
	) {
		const row = db
			.prepare("SELECT * FROM intake_consent_operations WHERE operation_id=?")
			.get(request.operationId);
		if (row.payload_hash !== consentOperationPayloadHash(args))
			throw consentDomainFailure(409);
	}
	return { args, result };
}
export function operationalConsentAuthorityId(anchor, request, args) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				"posta/consent-domain-operation/v1",
				anchor.installationId,
				args.tenant,
				args.actor,
				request.operation,
				request.operationId,
			]),
		)
		.digest("hex");
}

export function captureOperationalConsentRequest(value) {
  try { return captureConsentRequest(value); } catch { throw consentDomainFailure(400); }
}
