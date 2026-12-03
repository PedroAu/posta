// Administrative V2 finalization only.  This builds the single conditional
// DynamoDB transaction that closes a previously recorded handover.  It does
// not execute AWS calls, establish host containment, reconcile recovery, or
// enable any operational gate.
import { createHash } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import { inspectFreshnessSnapshot } from "./freshness-dynamo-protocol.mjs";
import {
	assertOperationalAuthorityHandoverClosed,
	operationalAuthorityGenerationRecordBytes,
} from "./operational-authority-handover-closed-contract.mjs";

const unavailable = () =>
	new Error("operational authority handover finalization v2 unavailable");
const s = (value) => ({ S: value });
const n = (value) => ({ N: value });

// These are administrative cut prerequisites, not claims made by the signed
// declaration.  A caller must separately prove each item before executing the
// transaction; this module intentionally has no API that turns them into
// readiness or send permission.
export const operationalAuthorityFinalizationPreconditions = Object.freeze([
	"handover transaction is durably observed as HANDOVER_RECORDED",
	"both local generation journals are sealed and reconciled",
	"legacy writers and SES credentials are contained by an independent fence",
	"recovery of every pending or unknown external result is complete",
	"DLQ owner and reservation state are independently observed and empty",
]);

function deepFreeze(value, seen = new WeakSet()) {
	if (!value || typeof value !== "object" || seen.has(value)) return value;
	seen.add(value);
	for (const child of Object.values(value)) deepFreeze(child, seen);
	return Object.freeze(value);
}

function context(value) {
	const verified = assertOperationalAuthorityHandoverClosed(value);
	const p = verified.payload;
	const tableName = p.table.tableName;
	const mainPk = s(`FRESHROOT#${p.installationId}#STORE#${p.storeId}`);
	const dlqPk = s(`DLQROOT#${p.installationId}`);
	const journalPk = s(`INSTALL#${p.installationId}#STORE#${p.storeId}`);
	const queuePk = s(`DLQ#${p.installationId}`);
	const key = (pk, sk) => ({ pk, sk: s(sk) });
	const mainRoot = key(mainPk, "MEDIATOR_BINDING");
	const dlqRoot = key(dlqPk, "BINDING");
	const journalState = key(journalPk, "STATE");
	const latest = key(queuePk, "LATEST_OPERATION");
	const owner = key(queuePk, "SESSION_OWNER");
	const reservation = key(queuePk, "READ_RESERVATION");
	const operation =
		p.oldDlqHead.form === "USED"
			? key(queuePk, `OP#${p.oldDlqHead.reservationId}`)
			: undefined;
	const generation = (next) =>
		key(journalPk, `GENV2#${next ? p.newGenerationId : p.oldGenerationId}`);
	return Object.freeze({
		verified,
		p,
		tableName,
		mainRoot,
		dlqRoot,
		journalState,
		latest,
		owner,
		reservation,
		operation,
		oldGeneration: generation(false),
		newGeneration: generation(true),
	});
}

function mainIdentity(p) {
	return {
		protocol: n("1"),
		installation_id: s(p.installationId),
		store_id: s(p.storeId),
		generation_id: s(p.newGenerationId),
		epoch_id: s(p.newEpochId),
		root_version: n(p.newRootVersion),
		binding_digest: s(p.newMainBindingDigest),
	};
}

function dlqIdentity(p) {
	return {
		protocol: n("1"),
		installation_id: s(p.installationId),
		generation_id: s(p.newGenerationId),
		session_id: s(p.newSessionId),
		root_version: n(p.newRootVersion),
		binding_digest: s(p.newDlqBindingDigest),
	};
}

function exactIdentityCondition(identity, phase) {
	const names = { "#phase": "phase" };
	const values = { ":phase": s(phase) };
	const conditions = ["#phase = :phase"];
	let index = 0;
	for (const [field, value] of Object.entries(identity)) {
		const name = `#i${index}`;
		const token = `:i${index}`;
		names[name] = field;
		values[token] = value;
		conditions.push(`${name} = ${token}`);
		index += 1;
	}
	return { names, values, condition: conditions.join(" AND ") };
}

function generationRecord(ctx, next) {
	const p = ctx.p;
	const bytes = operationalAuthorityGenerationRecordBytes(p, next);
	return {
		pk: ctx[next ? "newGeneration" : "oldGeneration"].pk,
		sk: ctx[next ? "newGeneration" : "oldGeneration"].sk,
		protocol: n("2"),
		record_bytes: s(bytes.toString("utf8")),
		record_sha256: s(
			next ? p.newGenerationRecordSha256 : p.oldGenerationRecordSha256,
		),
	};
}

function receipt(ctx) {
	const { p, verified } = ctx;
	const bytes = Buffer.from(
		JSON.stringify([
			"posta/operational-authority-handover-receipt/v2",
			verified.payload,
			verified.signature,
			verified.signerDigest,
		]),
		"utf8",
	);
	return {
		pk: s(`HANDOVER#${p.handoverId}`),
		sk: s("RECEIPT"),
		protocol: n("2"),
		record_bytes: s(bytes.toString("utf8")),
		record_sha256: s(createHash("sha256").update(bytes).digest("hex")),
		declaration_digest: s(verified.digest),
		old_dlq_head_sha256: s(p.oldDlqHeadSha256),
		old_generation_record_sha256: s(p.oldGenerationRecordSha256),
		new_generation_record_sha256: s(p.newGenerationRecordSha256),
	};
}

function conditionCheck(tableName, key, condition, names, values) {
	return {
		ConditionCheck: {
			TableName: tableName,
			Key: key,
			ConditionExpression: condition,
			...(names ? { ExpressionAttributeNames: names } : {}),
			...(values ? { ExpressionAttributeValues: values } : {}),
		},
	};
}

function generationCheck(ctx, next) {
	const item = generationRecord(ctx, next);
	return conditionCheck(
		ctx.tableName,
		{ pk: item.pk, sk: item.sk },
		"protocol = :protocol AND record_bytes = :bytes AND record_sha256 = :digest",
		undefined,
		{
			":protocol": item.protocol,
			":bytes": item.record_bytes,
			":digest": item.record_sha256,
		},
	);
}

function receiptCheck(ctx) {
	const item = receipt(ctx);
	const names = {};
	const values = {};
	const conditions = [];
	let index = 0;
	for (const [field, value] of Object.entries(item).filter(
		([field]) => field !== "pk" && field !== "sk",
	)) {
		const name = `#r${index}`;
		const token = `:r${index}`;
		names[name] = field;
		values[token] = value;
		conditions.push(`${name} = ${token}`);
		index += 1;
	}
	return conditionCheck(
		ctx.tableName,
		{ pk: item.pk, sk: item.sk },
		conditions.join(" AND "),
		names,
		values,
	);
}

function journalUpdate(ctx) {
	const { p } = ctx;
	const names = { "#state": "state" };
	const values = {
		":protocol": n("1"),
		":installation": s(p.installationId),
		":store": s(p.storeId),
		":generation": s(p.newGenerationId),
		":epoch": s(p.newEpochId),
		":version": n(p.newGenesis.version),
		":position": n(p.newGenesis.position),
		":commitment": s(p.newGenesis.commitment),
		":handover": s("HANDOVER"),
		":confirmed": s("CONFIRMED"),
	};
	return {
		Update: {
			TableName: ctx.tableName,
			Key: ctx.journalState,
			UpdateExpression: "SET #state = :confirmed",
			ConditionExpression:
				"protocol = :protocol AND installation_id = :installation AND store_id = :store AND generation_id = :generation AND epoch_id = :epoch AND version = :version AND #position = :position AND commitment = :commitment AND #state = :handover AND attribute_not_exists(operation_id)",
			ExpressionAttributeNames: { ...names, "#position": "position" },
			ExpressionAttributeValues: values,
		},
	};
}

function rootUpdate(ctx, key, identity) {
	const expected = exactIdentityCondition(identity, "HANDOVER");
	return {
		Update: {
			TableName: ctx.tableName,
			Key: key,
			UpdateExpression: "SET #phase = :active",
			ConditionExpression: expected.condition,
			ExpressionAttributeNames: expected.names,
			ExpressionAttributeValues: {
				...expected.values,
				":active": s("ACTIVE"),
			},
		},
	};
}

function queueUpdate(ctx) {
	const { p } = ctx;
	const used = p.oldDlqHead.form === "USED";
	const values = {
		":protocol": n("4"),
		":installation": s(p.installationId),
		":handover": s("HANDOVER"),
		":ready": s("READY"),
	};
	const conditions = [
		"protocol = :protocol",
		"installation_id = :installation",
		"#state = :handover",
	];
	if (used) {
		values[":reservation"] = s(p.oldDlqHead.reservationId);
		values[":kind"] = s(p.oldDlqHead.operationKind);
		conditions.push("reservation_id = :reservation", "operation_kind = :kind");
	} else
		conditions.push(
			"attribute_not_exists(reservation_id)",
			"attribute_not_exists(operation_kind)",
		);
	return {
		Update: {
			TableName: ctx.tableName,
			Key: ctx.latest,
			UpdateExpression: used
				? "SET #state = :ready REMOVE reservation_id, operation_kind"
				: "SET #state = :ready",
			ConditionExpression: conditions.join(" AND "),
			ExpressionAttributeNames: { "#state": "state" },
			ExpressionAttributeValues: values,
		},
	};
}

function absentCheck(ctx, key) {
	return conditionCheck(
		ctx.tableName,
		key,
		"attribute_not_exists(pk) AND attribute_not_exists(sk)",
	);
}

function acknowledgedOperationCheck(ctx) {
	const p = ctx.p;
	return conditionCheck(
		ctx.tableName,
		ctx.operation,
		"protocol = :protocol AND installation_id = :installation AND reservation_id = :reservation AND operation_kind = :kind AND #state = :acknowledged",
		{ "#state": "state" },
		{
			":protocol": n("4"),
			":installation": s(p.installationId),
			":reservation": s(p.oldDlqHead.reservationId),
			":kind": s(p.oldDlqHead.operationKind),
			":acknowledged": s("ACKNOWLEDGED"),
		},
	);
}

function transactionItems(value) {
	const ctx = context(value);
	const mainIdentityValue = mainIdentity(ctx.p);
	const dlqIdentityValue = dlqIdentity(ctx.p);
	const items = [
		rootUpdate(ctx, ctx.mainRoot, mainIdentityValue),
		generationCheck(ctx, false),
		generationCheck(ctx, true),
		receiptCheck(ctx),
		journalUpdate(ctx),
		rootUpdate(ctx, ctx.dlqRoot, dlqIdentityValue),
		queueUpdate(ctx),
		absentCheck(ctx, ctx.owner),
		absentCheck(ctx, ctx.reservation),
	];
	if (ctx.operation) items.push(acknowledgedOperationCheck(ctx));
	return { ctx, items };
}

function operationKey(item) {
	const operation = item.Update ?? item.ConditionCheck;
	return operation.Key;
}

export function buildOperationalAuthorityHandoverFinalizationV2Transaction(
	value,
) {
	const { items } = transactionItems(value);
	const keys = items.map((item) => {
		const key = operationKey(item);
		return `${key.pk.S}\u0000${key.sk.S}`;
	});
	if (items.length !== (value.payload.oldDlqHead.form === "USED" ? 10 : 9))
		throw unavailable();
	if (new Set(keys).size !== items.length) throw unavailable();
	return deepFreeze({ TransactItems: items });
}

export function buildOperationalAuthorityHandoverFinalizationV2Observation(
	value,
) {
	const transaction =
		buildOperationalAuthorityHandoverFinalizationV2Transaction(value);
	return deepFreeze({
		TransactItems: transaction.TransactItems.map((item) => ({
			Get: {
				TableName: (item.Update ?? item.ConditionCheck).TableName,
				Key: operationKey(item),
			},
		})),
	});
}

function exact(actual, expected) {
	if (
		!actual ||
		typeof actual !== "object" ||
		Array.isArray(actual) ||
		Object.keys(actual).sort().join(",") !== Object.keys(expected).sort().join(",")
	)
		return false;
	return Object.entries(expected).every(([field, wanted]) => {
		const value = actual[field];
		const type = Object.keys(wanted)[0];
		return (
			value &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			Object.keys(value).length === 1 &&
			value[type] === wanted[type]
		);
	});
}

function expectedItems(value) {
	const { ctx } = transactionItems(value);
	const main = { ...ctx.mainRoot, ...mainIdentity(ctx.p), phase: s("ACTIVE") };
	const dlq = { ...ctx.dlqRoot, ...dlqIdentity(ctx.p), phase: s("ACTIVE") };
	const p = ctx.p;
	const journal = {
		...ctx.journalState,
		protocol: n("1"),
		installation_id: s(p.installationId),
		store_id: s(p.storeId),
		generation_id: s(p.newGenerationId),
		epoch_id: s(p.newEpochId),
		version: n(p.newGenesis.version),
		position: n(p.newGenesis.position),
		commitment: s(p.newGenesis.commitment),
		state: s("CONFIRMED"),
	};
	const queue = {
		...ctx.latest,
		protocol: n("4"),
		installation_id: s(p.installationId),
		state: s("READY"),
	};
	const rows = [
		main,
		generationRecord(ctx, false),
		generationRecord(ctx, true),
		receipt(ctx),
		journal,
		dlq,
		queue,
		undefined,
		undefined,
	];
	if (ctx.operation) {
		rows.push({
			...ctx.operation,
			protocol: n("4"),
			installation_id: s(p.installationId),
			reservation_id: s(p.oldDlqHead.reservationId),
			operation_kind: s(p.oldDlqHead.operationKind),
			state: s("ACKNOWLEDGED"),
		});
	}
	return rows;
}

export function inspectOperationalAuthorityHandoverFinalizationV2Observation(
	value,
	response,
) {
	const expected = expectedItems(value);
	const uncertain = (status = "UNCERTAIN") =>
		Object.freeze({
			status,
			finalized: false,
			physicalTableBound: false,
			authorityCurrent: false,
			authorityHeadVerified: false,
			recoveryValidated: false,
			production: false,
			clean: false,
			admission: false,
			ack: false,
			deletePermitted: false,
			retryPermitted: false,
			send: false,
			productionReady: false,
		});
	if (
		response?.$metadata?.httpStatusCode !== 200 ||
		!Array.isArray(response.Responses) ||
		response.Responses.length !== expected.length ||
		Array.from({ length: expected.length }, (_, index) => index).some(
			(index) => !Object.hasOwn(response.Responses, index),
		) ||
		response.Responses.some(
			(row) =>
				!row ||
				typeof row !== "object" ||
				Array.isArray(row) ||
				Object.keys(row).some((field) => field !== "Item"),
		)
	)
		return uncertain();
	for (let index = 0; index < expected.length; index += 1) {
		const item = response.Responses[index].Item;
		if (expected[index] === undefined) {
			if (item !== undefined) return uncertain("DIVERGED");
		} else if (!exact(item, expected[index])) {
			return uncertain(item === undefined ? "UNCERTAIN" : "DIVERGED");
		}
	}
	return Object.freeze({
		status: "FINALIZATION_RECORDED",
		finalized: true,
		physicalTableBound: false,
		authorityCurrent: false,
		authorityHeadVerified: false,
		recoveryValidated: false,
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		retryPermitted: false,
		send: false,
		productionReady: false,
	});
}


// Ongoing fixed read for the V2 guarded SDK composition. Main ACTIVE root and
// exact successor GENV2 are in the SAME six-item TransactGet, alongside the
// immutable predecessor/receipt, current main head and current DLQ root.
// Queue LATEST_OPERATION/owner/reservation may legitimately advance after
// finalization and are not reinterpreted as the initial empty generation.
export function buildOperationalAuthorityCurrentGenerationV2Observation(value) {
  const request = buildOperationalAuthorityHandoverFinalizationV2Observation(value);
  return deepFreeze({ TransactItems: [4, 1, 3, 5, 0, 2].map(index => request.TransactItems[index]) });
}

export function matchesOperationalAuthorityCurrentGenerationV2Observation(value, expectedHead, response) {
  const p = assertOperationalAuthorityHandoverClosed(value).payload;
  const expected = expectedItems(value);
  if (!expectedHead || Object.keys(expectedHead).length !== 3 ||
      !['expectedVersion', 'previousPosition', 'previousCommitment'].every(name => Object.hasOwn(expectedHead, name)) ||
      !/^(0|[1-9][0-9]{0,19})$/.test(expectedHead.expectedVersion ?? '') ||
      !/^(0|[1-9][0-9]{0,19})$/.test(expectedHead.previousPosition ?? '') ||
      !/^[a-f0-9]{64}$/.test(expectedHead.previousCommitment ?? '') ||
      BigInt(expectedHead.expectedVersion) > (1n << 64n) - 1n || BigInt(expectedHead.previousPosition) > (1n << 64n) - 1n ||
      BigInt(expectedHead.expectedVersion) < BigInt(p.newGenesis.version) ||
      (expectedHead.previousPosition === '0' && expectedHead.previousCommitment !== p.newGenesis.commitment)) return false;
  const main = { ...expected[4], version: n(expectedHead.expectedVersion), position: n(expectedHead.previousPosition), commitment: s(expectedHead.previousCommitment) };
  const rows = [main, expected[1], expected[3], expected[5], expected[0], expected[2]];
  if (response?.$metadata?.httpStatusCode !== 200 || !Array.isArray(response.Responses) || response.Responses.length !== rows.length) return false;
  return rows.every((item, index) => {
    const row = response.Responses[index];
    return row && Object.keys(row).length === 1 && Object.hasOwn(row, 'Item') && exact(row.Item, item);
  });
}

// The guard checks immutable lineage/roots before exposing even an uncertain
// head. Head matching is performed separately by the method-specific reader.
export function matchesOperationalAuthorityCurrentGenerationV2Records(value, response) {
 const expected=expectedItems(value), indexes=[4,1,3,5,0,2];
 if(response?.$metadata?.httpStatusCode!==200 || !Array.isArray(response.Responses) || response.Responses.length!==6)return false;
 return indexes.slice(1).every((index,offset)=>{
  const row=response.Responses[offset+1];
  return row && Object.keys(row).length===1 && Object.hasOwn(row,'Item') && exact(row.Item,expected[index]);
 });
}

export function buildOperationalAuthorityCurrentGenerationPreparedV2Observation(value, operationId) {
 const current=buildOperationalAuthorityCurrentGenerationV2Observation(value);
 if(typeof operationId!=='string' || !/^[A-Za-z0-9._-]{1,128}$/.test(operationId))throw unavailable();
 const state=current.TransactItems[0].Get;
 const operation={Get:{TableName:state.TableName,Key:{pk:state.Key.pk,sk:s(`OP#${operationId}`)}}};
 return deepFreeze({TransactItems:[current.TransactItems[0],operation,...current.TransactItems.slice(1)]});
}

export function matchesOperationalAuthorityCurrentGenerationPreparedV2Observation(value, payload, response) {
 const p=assertOperationalAuthorityHandoverClosed(value).payload;
 const fields=['operationId','operationType','expectedVersion','previousCommitment','previousPosition','position','nextCommitment'];
 const input=capturePlainData(payload,fields);
 if(Object.keys(input).length!==fields.length || response?.$metadata?.httpStatusCode!==200 || !Array.isArray(response.Responses) || response.Responses.length!==7)return false;
 const records={$metadata:response.$metadata,Responses:[response.Responses[0],...response.Responses.slice(2)]};
 if(!matchesOperationalAuthorityCurrentGenerationV2Records(value,records))return false;
 const identity={table:p.table.tableName,installationId:p.installationId,storeId:p.storeId,generationId:p.newGenerationId,epochId:p.newEpochId};
 try {
  // nextCommitment is authenticated by the caller's local V2 journal, not by
  // this PREPARED remote row. The remote proves this exact predecessor/OP only.
  const snapshot=inspectFreshnessSnapshot({...identity,...input},{$metadata:response.$metadata,Responses:response.Responses.slice(0,2)});
  return BigInt(input.expectedVersion)>=BigInt(p.newGenesis.version) &&
   (input.previousPosition!=='0' || input.previousCommitment===p.newGenesis.commitment) && snapshot.remoteState==='PREPARED';
 }catch{return false;}
}
