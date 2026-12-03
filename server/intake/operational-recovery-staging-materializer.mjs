// Zero-argument production composition for the closed recovery staging V2.
// It consumes one authenticated handover snapshot across the journal and
// stager, persists only a sealed publication candidate and opens no gate.
import {
	claimOperationalAuthorityHandoverClosed,
	consumeOperationalAuthorityHandoverStagingGuard,
	loadOperationalAuthorityHandoverClosed,
	openOperationalAuthorityHandoverForStagingGuarded,
} from "./operational-authority-handover-loader-engine.mjs";
import {
	claimOperationalRecoveryHistoricalArchive,
	loadOperationalRecoveryHistoricalArchive,
} from "./operational-recovery-archive-engine.mjs";
import { prepareOperationalRecoveryJournalSealV2FromPinnedCredentials } from "./operational-recovery-journal-seal-v2-engine.mjs";
import { loadOperationalRecoveryJournalSealV2PinnedCredentials } from "./operational-recovery-journal-seal-v2-loader-engine.mjs";
import { loadFinalizedOperationalRecoveryReplayV2 } from "./operational-recovery-replay-v2-engine.mjs";
import { stageOperationalRecoveryV2 } from "./operational-recovery-stager-engine.mjs";
import { installOperationalRecoveryStagingReferenceCandidate } from "./operational-recovery-staging-reference-candidate.mjs";

const unavailable = () =>
	new Error("operational recovery staging materializer unavailable");
const closedGates = Object.freeze([
	"physicalTableBound",
	"authorityCurrent",
	"authorityHeadVerified",
	"recoveryValidated",
	"recoveryPermitted",
	"activationPermitted",
	"clean",
	"admission",
	"ack",
	"deletePermitted",
	"retryPermitted",
	"send",
	"production",
	"productionReady",
]);

function assertClosed(result) {
	if (
		!result ||
		result.protocol !== "OPERATIONAL_RECOVERY_STAGING_CLOSED_V2" ||
		result.historicalArtifactBindingVerified !== true ||
		result.preReplayCopyIdentityVerified !== true ||
		result.stagedCopyBound !== true ||
		closedGates.some((gate) => result[gate] !== false) ||
		!Buffer.isBuffer(result.referenceBytes)
	)
		throw unavailable();
}

export async function materializeOperationalRecoveryStagingV2(...unexpected) {
	let referenceBytes;
	try {
		if (unexpected.length !== 0) throw unavailable();
		const handoverCapability = loadOperationalAuthorityHandoverClosed();
		const handoverSession =
			claimOperationalAuthorityHandoverClosed(handoverCapability);
		const handover =
			openOperationalAuthorityHandoverForStagingGuarded(handoverSession);
		const { verifiedHandover } = handover;
		const replayCapability = loadFinalizedOperationalRecoveryReplayV2();
		const archiveSession = claimOperationalRecoveryHistoricalArchive(
			loadOperationalRecoveryHistoricalArchive(),
		);
		const pinnedCredentials =
			loadOperationalRecoveryJournalSealV2PinnedCredentials();
		const journalSealCapability =
			prepareOperationalRecoveryJournalSealV2FromPinnedCredentials({
				pinnedCredentials,
				verifiedHandover,
			});
		consumeOperationalAuthorityHandoverStagingGuard(handover.guard);
		const result = await stageOperationalRecoveryV2({
			archiveSession,
			replayCapability,
			verifiedHandover,
			journalSealCapability,
		});
		assertClosed(result);
		referenceBytes = result.referenceBytes;
		const publication =
			installOperationalRecoveryStagingReferenceCandidate(referenceBytes);
		return Object.freeze({
			protocol: result.protocol,
			stagingId: result.stagingId,
			publicationInstalled: publication.installed,
			publicationIdempotent: publication.idempotent,
			historicalArtifactBindingVerified: true,
			preReplayCopyIdentityVerified: true,
			stagedCopyBound: true,
			...Object.fromEntries(closedGates.map((gate) => [gate, false])),
		});
	} catch {
		throw unavailable();
	} finally {
		if (referenceBytes) referenceBytes.fill(0);
	}
}
