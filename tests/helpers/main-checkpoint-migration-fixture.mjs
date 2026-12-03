// Synthetic signed handover and historical response for local migration tests.
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {operationalAuthorityHandoverClosedSigningBytes,verifyOperationalAuthorityHandoverClosed} from '../../server/intake/operational-authority-handover-closed-contract.mjs';
import {deriveOperationalAuthorityGenerationGenesisV2} from '../../server/intake/operational-authority-generation-genesis-v2.mjs';
const keys = generateKeyPairSync("ed25519");
const h = (character) => character.repeat(64);

const base = {
	format: 1,
	protocol: "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2",
	handoverId: "11111111-1111-4111-8111-111111111111",
	installationId: "posta-rhcursos",
	storeId: "main",
	oldGenerationId: "generation-old",
	newGenerationId: "generation-new",
	oldEpochId: "epoch-old",
	newEpochId: "epoch-new",
	oldSessionId: "22222222-2222-4222-8222-222222222222",
	newSessionId: "33333333-3333-4333-8333-333333333333",
	oldRootVersion: "7",
	newRootVersion: "8",
	oldMainBindingDigest: h("1"),
	newMainBindingDigest: h("2"),
	oldDlqBindingDigest: h("3"),
	newDlqBindingDigest: h("4"),
	oldMainWitnessDigest: h("5"),
	newMainWitnessDigest: h("6"),
	oldDlqWitnessDigest: h("7"),
	newDlqWitnessDigest: h("8"),
	oldMainRootDigest: h("9"),
	newMainRootDigest: h("a"),
	oldDlqRootDigest: h("b"),
	newDlqRootDigest: h("c"),
	table: {
		account: "620444453976",
		region: "us-east-2",
		tableName: "posta-authority",
		tableId: "44444444-4444-4444-8444-444444444444",
	},
	oldHead: {
		position: "19",
		version: "41",
		commitment: h("d"),
		snapshot: h("e"),
	},
	newGenesis: {
		position: "0",
		version: "42",
		commitment: h("f"),
		snapshot: h("0"),
	},
	oldDlqHead: { form: "INITIAL", state: "READY" },
	oldGenerationRecordSha256: h("1"),
	newGenerationRecordSha256: h("2"),
	oldDlqHeadSha256: h("3"),
};

function generationRecordBytes(value, next) {
	const head = next ? value.newGenesis : value.oldHead;
	return Buffer.from(
		JSON.stringify([
			"posta/operational-authority-generation/v2",
			value.installationId,
			value.storeId,
			next ? value.newGenerationId : value.oldGenerationId,
			next ? value.newEpochId : value.oldEpochId,
			next ? value.newSessionId : value.oldSessionId,
			next ? value.newRootVersion : value.oldRootVersion,
			next ? value.newMainBindingDigest : value.oldMainBindingDigest,
			next ? value.newDlqBindingDigest : value.oldDlqBindingDigest,
			next ? value.newMainWitnessDigest : value.oldMainWitnessDigest,
			next ? value.newDlqWitnessDigest : value.oldDlqWitnessDigest,
			next ? value.newMainRootDigest : value.oldMainRootDigest,
			next ? value.newDlqRootDigest : value.oldDlqRootDigest,
			head.position,
			head.version,
			head.commitment,
			head.snapshot,
		]),
		"utf8",
	);
}

function dlqHeadBytes(value) {
	return Buffer.from(
		JSON.stringify([
			"posta/operational-authority-dlq-head/v2",
			value.installationId,
			value.oldDlqHead.form,
			value.oldDlqHead.state,
			...(value.oldDlqHead.form === "USED"
				? [value.oldDlqHead.reservationId, value.oldDlqHead.operationKind]
				: []),
		]),
		"utf8",
	);
}

function withDigests(value) {
	return {
		...value,
		oldGenerationRecordSha256: createHash("sha256")
			.update(generationRecordBytes(value, false))
			.digest("hex"),
		newGenerationRecordSha256: createHash("sha256")
			.update(generationRecordBytes(value, true))
			.digest("hex"),
		oldDlqHeadSha256: createHash("sha256")
			.update(dlqHeadBytes(value))
			.digest("hex"),
	};
}

function verified(value = withDigests(base)) {
	const payload = withDigests(value);
	const bytes = operationalAuthorityHandoverClosedSigningBytes(payload);
	return verifyOperationalAuthorityHandoverClosed({
		envelope: {
			payload,
			signature: sign(null, bytes, keys.privateKey).toString("base64url"),
		},
		publicKey: keys.publicKey,
		expectedDigest: createHash("sha256").update(bytes).digest("hex"),
	});
}

function finalRows(statement) {
	const p = statement.payload;
	const mainRoot = {
		pk: { S: `FRESHROOT#${p.installationId}#STORE#${p.storeId}` },
		sk: { S: "MEDIATOR_BINDING" },
		protocol: { N: "1" },
		installation_id: { S: p.installationId },
		store_id: { S: p.storeId },
		generation_id: { S: p.newGenerationId },
		epoch_id: { S: p.newEpochId },
		root_version: { N: p.newRootVersion },
		binding_digest: { S: p.newMainBindingDigest },
		phase: { S: "ACTIVE" },
	};
	const dlqRoot = {
		pk: { S: `DLQROOT#${p.installationId}` },
		sk: { S: "BINDING" },
		protocol: { N: "1" },
		installation_id: { S: p.installationId },
		generation_id: { S: p.newGenerationId },
		session_id: { S: p.newSessionId },
		root_version: { N: p.newRootVersion },
		binding_digest: { S: p.newDlqBindingDigest },
		phase: { S: "ACTIVE" },
	};
	const generation = (next) => ({
		pk: {
			S: `INSTALL#${p.installationId}#STORE#${p.storeId}`,
		},
		sk: { S: `GENV2#${next ? p.newGenerationId : p.oldGenerationId}` },
		protocol: { N: "2" },
		record_bytes: {
			S: generationRecordBytes(p, next).toString("utf8"),
		},
		record_sha256: {
			S: next
				? p.newGenerationRecordSha256
				: p.oldGenerationRecordSha256,
		},
	});
	const receiptBytes = Buffer.from(
		JSON.stringify([
			"posta/operational-authority-handover-receipt/v2",
			statement.payload,
			statement.signature,
			statement.signerDigest,
		]),
		"utf8",
	);
	const receipt = {
		pk: { S: `HANDOVER#${p.handoverId}` },
		sk: { S: "RECEIPT" },
		protocol: { N: "2" },
		record_bytes: { S: receiptBytes.toString("utf8") },
		record_sha256: {
			S: createHash("sha256").update(receiptBytes).digest("hex"),
		},
		declaration_digest: { S: statement.digest },
		old_dlq_head_sha256: { S: p.oldDlqHeadSha256 },
		old_generation_record_sha256: { S: p.oldGenerationRecordSha256 },
		new_generation_record_sha256: { S: p.newGenerationRecordSha256 },
	};
	const journal = {
		pk: { S: `INSTALL#${p.installationId}#STORE#${p.storeId}` },
		sk: { S: "STATE" },
		protocol: { N: "1" },
		installation_id: { S: p.installationId },
		store_id: { S: p.storeId },
		generation_id: { S: p.newGenerationId },
		epoch_id: { S: p.newEpochId },
		version: { N: p.newGenesis.version },
		position: { N: p.newGenesis.position },
		commitment: { S: p.newGenesis.commitment },
		state: { S: "CONFIRMED" },
	};
	const queue = {
		pk: { S: `DLQ#${p.installationId}` },
		sk: { S: "LATEST_OPERATION" },
		protocol: { N: "4" },
		installation_id: { S: p.installationId },
		state: { S: "READY" },
	};
	const rows = [mainRoot, generation(false), generation(true), receipt, journal, dlqRoot, queue, undefined, undefined];
	if (p.oldDlqHead.form === "USED") {
		rows.push({
			pk: { S: `DLQ#${p.installationId}` },
			sk: { S: `OP#${p.oldDlqHead.reservationId}` },
			protocol: { N: "4" },
			installation_id: { S: p.installationId },
			reservation_id: { S: p.oldDlqHead.reservationId },
			operation_kind: { S: p.oldDlqHead.operationKind },
			state: { S: "ACKNOWLEDGED" },
		});
	}
	return rows;
}

function response(rows) {
	return {
		$metadata: { httpStatusCode: 200 },
		Responses: rows.map((Item) => ({ Item })),
	};
}
export function mainCheckpointMigrationHandoverFixture({oldHead,newRoot,targetKey,installationId='installation',oldGenerationId='old-generation',newGenerationId='new-generation',oldEpochId='old-epoch',newEpochId='new-epoch'}) {
  let payload=withDigests({...base,installationId,oldGenerationId,newGenerationId,oldEpochId,newEpochId,oldHead,newGenesis:{position:'0',version:String(BigInt(oldHead.version)+1n),commitment:'0'.repeat(64),snapshot:newRoot}});
  payload=withDigests({...payload,newGenesis:deriveOperationalAuthorityGenerationGenesisV2(payload,targetKey)});
  const statement=verified(payload);
  return {verifiedHandover:statement,finalizationBytes:mainCheckpointHistoricalFinalizationFixture(statement)};
}
export function mainCheckpointHistoricalFinalizationFixture(statement) {
  const sorted=value=>Array.isArray(value)?value.map(sorted):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,sorted(value[key])])):value;
  const historical=response(finalRows(statement));
  const finalizationBytes=Buffer.from(JSON.stringify({protocol:'POSTA_MAIN_CHECKPOINT_FINALIZATION_EVIDENCE_V1',handoverSha256:statement.digest,response:{$metadata:historical.$metadata,Responses:historical.Responses.map(row=>sorted(JSON.parse(JSON.stringify(row))))}})+'\n');
  return finalizationBytes;
}

export function mainCheckpointHistoricalFinalizationRowsFixture(statement) { return finalRows(statement); }
