// Synthetic artifact preparation shared by host tests and the isolated Linux proof.
import { createHash, createPublicKey } from "node:crypto";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
function planWithPrevious(kind, source, handover) {
	const title = kind === "main" ? "Main" : "Dlq";
	const plan = JSON.parse(source);
	plan.previous = {
		...plan.previous,
		generationId: handover.oldGenerationId,
		epochId: handover.oldEpochId,
		rootVersion: handover.oldRootVersion,
		bindingDigest: handover[`old${title}BindingDigest`],
		subjectId: kind === "main" ? "main" : handover.oldSessionId,
	};
	return rehashPlan(plan);
}
export function rehashPlan(plan) {
	const record = (value) => ({
		installationId: value.installationId,
		generationId: value.generationId,
		epochId: value.epochId,
		rootVersion: value.rootVersion,
		digest: value.bindingDigest,
		table: value.table,
		...(plan.kind === "main"
			? { storeId: value.subjectId }
			: { sessionId: value.subjectId }),
	});
	const summary = {
		kind: plan.kind,
		previous: record(plan.previous),
		pending: record(plan.pending),
		barrier: record(plan.barrier),
	};
	plan.operationId = hash(
		Buffer.from(
			JSON.stringify(["posta/two-domain-root-transition/v1", summary]),
		),
	);
	return Buffer.from(JSON.stringify(plan));
}
export const artifactNames = {
	handover: "handover.json",
	mainPlan: "main-plan.json",
	dlqPlan: "dlq-plan.json",
	mainBundle: "main-bundle.json",
	dlqBundle: "dlq-bundle.json",
	administrativePublicKey: "administrative-public-key.pem",
	mainWitnessPublicKey: "main-witness-public-key.pem",
	dlqWitnessPublicKey: "dlq-witness-public-key.pem",
	mainWitnessPins: "main-witness-pins.json",
	dlqWitnessPins: "dlq-witness-pins.json",
};
export function createOperationalV2CoordinatorArtifactMaterial(fixture) {
	const handover = fixture.verifiedHandover.payload;
	const artifacts = {
		handover: Buffer.from(
			`${JSON.stringify({
				version: 1,
				protocol: "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2",
				expectedDigest: fixture.verifiedHandover.digest,
				publicKey: createPublicKey(fixture.artifacts.administrativePublicKeyPem)
					.export({ type: "spki", format: "der" })
					.toString("base64url"),
				envelope: {
					payload: handover,
					signature: fixture.verifiedHandover.signature,
				},
			})}\n`,
		),
		mainPlan: planWithPrevious(
			"main",
			fixture.artifacts.mainPlanBytes,
			handover,
		),
		dlqPlan: planWithPrevious("dlq", fixture.artifacts.dlqPlanBytes, handover),
	};
	for (const key of Object.keys(artifactNames).filter(
		(k) => !Object.hasOwn(artifacts, k),
	))
		artifacts[key] = Buffer.from(
			fixture.artifacts[`${key}${key.includes("PublicKey") ? "Pem" : "Bytes"}`],
		);
	const anchor = {
		version: 1,
		protocol: "POSTA_COORDINATOR_V2_ARTIFACT_ANCHOR_V1",
		installationId: handover.installationId,
		generationId: handover.newGenerationId,
		epochId: handover.newEpochId,
		rootVersion: handover.newRootVersion,
		table: handover.table,
		handoverExpectedDigest: fixture.verifiedHandover.digest,
	};
	for (const kind of ["main", "dlq"]) {
		const title = kind === "main" ? "Main" : "Dlq";
		for (const suffix of ["BindingDigest", "RootDigest", "WitnessDigest"])
			anchor[`${kind}${suffix}`] = handover[`new${title}${suffix}`];
	}
	return { artifacts, anchor };
}
