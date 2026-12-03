// One closed-only DynamoDB transaction binds both administrative roots and
// the main journal head. It never activates work and exposes no AWS client.
import { createHash, KeyObject } from "node:crypto";
import {
	assertOperationalAuthorityHandoverClosed,
	operationalAuthorityDlqHeadBytes,
	operationalAuthorityGenerationRecordBytes,
	verifyOperationalAuthorityHandoverClosed,
} from "./operational-authority-handover-closed-contract.mjs";

const unavailable = () =>
	new Error("operational authority handover transaction unavailable");
const s = (value) => ({ S: value });
const n = (value) => ({ N: value });

function deepFreeze(value, seen = new WeakSet()) {
	if (!value || typeof value !== "object" || seen.has(value)) return value;
	seen.add(value);
	for (const child of Object.values(value)) deepFreeze(child, seen);
	return Object.freeze(value);
}

function state(value) {
	const verified = assertOperationalAuthorityHandoverClosed(value);
	const p = verified.payload;
	const tableName = p.table.tableName;
	const mainPk = s(`FRESHROOT#${p.installationId}#STORE#${p.storeId}`);
	const dlqPk = s(`DLQROOT#${p.installationId}`);
	const journalPk = s(`INSTALL#${p.installationId}#STORE#${p.storeId}`);
	const queuePk = s(`DLQ#${p.installationId}`);
	const key = (pk, sk) => ({ pk, sk: s(sk) });
	const mainIdentity = (next) => ({
		protocol: n("1"),
		installation_id: s(p.installationId),
		store_id: s(p.storeId),
		generation_id: s(next ? p.newGenerationId : p.oldGenerationId),
		epoch_id: s(next ? p.newEpochId : p.oldEpochId),
		root_version: n(next ? p.newRootVersion : p.oldRootVersion),
		binding_digest: s(next ? p.newMainBindingDigest : p.oldMainBindingDigest),
	});
	const dlqIdentity = (next) => ({
		protocol: n("1"),
		installation_id: s(p.installationId),
		generation_id: s(next ? p.newGenerationId : p.oldGenerationId),
		session_id: s(next ? p.newSessionId : p.oldSessionId),
		root_version: n(next ? p.newRootVersion : p.oldRootVersion),
		binding_digest: s(next ? p.newDlqBindingDigest : p.oldDlqBindingDigest),
	});
	const mainKeys = (next) => ({
		root: key(mainPk, "MEDIATOR_BINDING"),
		generation: key(
			mainPk,
			`GEN#${next ? p.newGenerationId : p.oldGenerationId}`,
		),
		epoch: key(mainPk, `EPOCH#${next ? p.newEpochId : p.oldEpochId}`),
		version: key(
			mainPk,
			`VERSION#${next ? p.newRootVersion : p.oldRootVersion}`,
		),
	});
	const dlqKeys = (next) => ({
		root: key(dlqPk, "BINDING"),
		generation: key(
			dlqPk,
			`GEN#${next ? p.newGenerationId : p.oldGenerationId}`,
		),
		session: key(dlqPk, `SESSION#${next ? p.newSessionId : p.oldSessionId}`),
		version: key(
			dlqPk,
			`VERSION#${next ? p.newRootVersion : p.oldRootVersion}`,
		),
	});
	return {
		verified,
		p,
		tableName,
		mainPk,
		dlqPk,
		journalPk,
		queuePk,
		mainOld: mainIdentity(false),
		mainNew: mainIdentity(true),
		dlqOld: dlqIdentity(false),
		dlqNew: dlqIdentity(true),
		mainOldKeys: mainKeys(false),
		mainNewKeys: mainKeys(true),
		dlqOldKeys: dlqKeys(false),
		dlqNewKeys: dlqKeys(true),
	};
}

function exactCondition(identity, phase) {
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

function ledgerCheck(tableName, key, identity) {
	const names = {};
	const values = {};
	const conditions = [];
	let index = 0;
	for (const [field, value] of Object.entries(identity)) {
		const name = `#c${index}`;
		const token = `:c${index}`;
		names[name] = field;
		values[token] = value;
		conditions.push(`${name} = ${token}`);
		index += 1;
	}
	return {
		ConditionCheck: {
			TableName: tableName,
			Key: key,
			ConditionExpression: conditions.join(" AND "),
			ExpressionAttributeNames: names,
			ExpressionAttributeValues: values,
		},
	};
}

function ledgerPut(tableName, key, identity) {
	return {
		Put: {
			TableName: tableName,
			Item: { ...key, ...identity },
			ConditionExpression:
				"attribute_not_exists(pk) AND attribute_not_exists(sk)",
		},
	};
}

function rootUpdate(tableName, key, oldIdentity, nextIdentity) {
	const expected = exactCondition(oldIdentity, "CLOSED");
	const names = { ...expected.names };
	const values = { ...expected.values, ":handover": s("HANDOVER") };
	const updates = ["#phase = :handover"];
	let index = 0;
	for (const [field, value] of Object.entries(nextIdentity)) {
		const name = `#n${index}`;
		const token = `:n${index}`;
		names[name] = field;
		values[token] = value;
		updates.push(`${name} = ${token}`);
		index += 1;
	}
	return {
		Update: {
			TableName: tableName,
			Key: key,
			UpdateExpression: `SET ${updates.join(", ")}`,
			ConditionExpression: expected.condition,
			ExpressionAttributeNames: names,
			ExpressionAttributeValues: values,
		},
	};
}

function journalStateUpdate(ctx) {
	const { p, tableName, journalPk } = ctx;
	return {
		Update: {
			TableName: tableName,
			Key: { pk: journalPk, sk: s("STATE") },
			UpdateExpression:
				"SET generation_id = :newGeneration, epoch_id = :newEpoch, version = :newVersion, #position = :newPosition, commitment = :newCommitment, #state = :handover",
			ConditionExpression:
				"protocol = :protocol AND installation_id = :installation AND store_id = :store AND generation_id = :oldGeneration AND epoch_id = :oldEpoch AND version = :oldVersion AND #position = :oldPosition AND commitment = :oldCommitment AND #state = :confirmed AND attribute_not_exists(operation_id)",
			ExpressionAttributeNames: { "#position": "position", "#state": "state" },
			ExpressionAttributeValues: {
				":protocol": n("1"),
				":installation": s(p.installationId),
				":store": s(p.storeId),
				":oldGeneration": s(p.oldGenerationId),
				":newGeneration": s(p.newGenerationId),
				":oldEpoch": s(p.oldEpochId),
				":newEpoch": s(p.newEpochId),
				":oldVersion": n(p.oldHead.version),
				":newVersion": n(p.newGenesis.version),
				":oldPosition": n(p.oldHead.position),
				":newPosition": n(p.newGenesis.position),
				":oldCommitment": s(p.oldHead.commitment),
				":newCommitment": s(p.newGenesis.commitment),
				":confirmed": s("CONFIRMED"),
				":handover": s("HANDOVER"),
			},
		},
	};
}

function journalGenerationItems(ctx) {
	const { p, tableName, journalPk } = ctx;
	const oldKey = { pk: journalPk, sk: s(`GENV2#${p.oldGenerationId}`) };
	const nextKey = { pk: journalPk, sk: s(`GENV2#${p.newGenerationId}`) };
	const oldBytes = operationalAuthorityGenerationRecordBytes(p, false).toString(
		"utf8",
	);
	const nextBytes = operationalAuthorityGenerationRecordBytes(p, true).toString(
		"utf8",
	);
	return {
		old: {
			ConditionCheck: {
				TableName: tableName,
				Key: oldKey,
				ConditionExpression:
					"protocol = :protocol AND record_bytes = :bytes AND record_sha256 = :digest",
				ExpressionAttributeValues: {
					":protocol": n("2"),
					":bytes": s(oldBytes),
					":digest": s(p.oldGenerationRecordSha256),
				},
			},
		},
		next: {
			Put: {
				TableName: tableName,
				Item: {
					...nextKey,
					protocol: n("2"),
					record_bytes: s(nextBytes),
					record_sha256: s(p.newGenerationRecordSha256),
				},
				ConditionExpression:
					"attribute_not_exists(pk) AND attribute_not_exists(sk)",
			},
		},
	};
}

function queueBoundaryItems(ctx) {
	const { p, tableName, queuePk } = ctx;
	const key = (sk) => ({ pk: queuePk, sk: s(sk) });
	const values = {
		":protocol": n("4"),
		":installation": s(p.installationId),
		":ready": s("READY"),
		":handover": s("HANDOVER"),
	};
	const used = p.oldDlqHead.form === "USED";
	if (used) {
		values[":reservation"] = s(p.oldDlqHead.reservationId);
		values[":kind"] = s(p.oldDlqHead.operationKind);
	}
	const items = [
		{
			Update: {
				TableName: tableName,
				Key: key("LATEST_OPERATION"),
				UpdateExpression: "SET #state = :handover",
				ConditionExpression: used
					? "protocol = :protocol AND installation_id = :installation AND #state = :ready AND reservation_id = :reservation AND operation_kind = :kind"
					: "protocol = :protocol AND installation_id = :installation AND #state = :ready AND attribute_not_exists(reservation_id) AND attribute_not_exists(operation_kind)",
				ExpressionAttributeNames: { "#state": "state" },
				ExpressionAttributeValues: values,
			},
		},
		...["SESSION_OWNER", "READ_RESERVATION"].map((sk) => ({
			ConditionCheck: {
				TableName: tableName,
				Key: key(sk),
				ConditionExpression:
					"attribute_not_exists(pk) AND attribute_not_exists(sk)",
			},
		})),
	];
	if (used)
		items.push({
			ConditionCheck: {
				TableName: tableName,
				Key: key(`OP#${p.oldDlqHead.reservationId}`),
				ConditionExpression:
					"protocol = :protocol AND installation_id = :installation AND reservation_id = :reservation AND operation_kind = :kind AND #state = :acknowledged",
				ExpressionAttributeNames: { "#state": "state" },
				ExpressionAttributeValues: {
					":protocol": n("4"),
					":installation": s(p.installationId),
					":reservation": s(p.oldDlqHead.reservationId),
					":kind": s(p.oldDlqHead.operationKind),
					":acknowledged": s("ACKNOWLEDGED"),
				},
			},
		});
	return items;
}

function receiptRecordBytes(verified) {
	return Buffer.from(
		JSON.stringify([
			"posta/operational-authority-handover-receipt/v2",
			verified.payload,
			verified.signature,
			verified.signerDigest,
		]),
		"utf8",
	);
}

function handoverReceipt(ctx) {
	const { p, tableName, verified } = ctx;
	const bytes = receiptRecordBytes(verified);
	return {
		Put: {
			TableName: tableName,
			Item: {
				pk: s(`HANDOVER#${p.handoverId}`),
				sk: s("RECEIPT"),
				protocol: n("2"),
				record_bytes: s(bytes.toString("utf8")),
				record_sha256: s(createHash("sha256").update(bytes).digest("hex")),
				declaration_digest: s(verified.digest),
				old_dlq_head_sha256: s(p.oldDlqHeadSha256),
				old_generation_record_sha256: s(p.oldGenerationRecordSha256),
				new_generation_record_sha256: s(p.newGenerationRecordSha256),
			},
			ConditionExpression:
				"attribute_not_exists(pk) AND attribute_not_exists(sk)",
		},
	};
}

function transactionParts(value) {
	const ctx = state(value);
	const journal = journalGenerationItems(ctx);
	const queue = queueBoundaryItems(ctx);
	return {
		ctx,
		items: [
			rootUpdate(ctx.tableName, ctx.mainOldKeys.root, ctx.mainOld, ctx.mainNew),
			ledgerCheck(ctx.tableName, ctx.mainOldKeys.generation, ctx.mainOld),
			ledgerCheck(ctx.tableName, ctx.mainOldKeys.epoch, ctx.mainOld),
			ledgerCheck(ctx.tableName, ctx.mainOldKeys.version, ctx.mainOld),
			ledgerPut(ctx.tableName, ctx.mainNewKeys.generation, ctx.mainNew),
			ledgerPut(ctx.tableName, ctx.mainNewKeys.epoch, ctx.mainNew),
			ledgerPut(ctx.tableName, ctx.mainNewKeys.version, ctx.mainNew),
			rootUpdate(ctx.tableName, ctx.dlqOldKeys.root, ctx.dlqOld, ctx.dlqNew),
			ledgerCheck(ctx.tableName, ctx.dlqOldKeys.generation, ctx.dlqOld),
			ledgerCheck(ctx.tableName, ctx.dlqOldKeys.session, ctx.dlqOld),
			ledgerCheck(ctx.tableName, ctx.dlqOldKeys.version, ctx.dlqOld),
			ledgerPut(ctx.tableName, ctx.dlqNewKeys.generation, ctx.dlqNew),
			ledgerPut(ctx.tableName, ctx.dlqNewKeys.session, ctx.dlqNew),
			ledgerPut(ctx.tableName, ctx.dlqNewKeys.version, ctx.dlqNew),
			journalStateUpdate(ctx),
			journal.old,
			journal.next,
			...queue,
			handoverReceipt(ctx),
		],
	};
}

export function buildOperationalAuthorityHandoverClosedTransaction(value) {
	const { items } = transactionParts(value);
	const keys = items.map((item) => {
		const operation = item.Update ?? item.Put ?? item.ConditionCheck;
		const key = operation.Key ?? {
			pk: operation.Item.pk,
			sk: operation.Item.sk,
		};
		return `${key.pk.S}\u0000${key.sk.S}`;
	});
	const expectedLength = value.payload.oldDlqHead.form === "USED" ? 22 : 21;
	if (items.length !== expectedLength || new Set(keys).size !== items.length)
		throw unavailable();
	return deepFreeze({ TransactItems: items });
}

// The close transaction shares every typed handover precondition. Its only
// writes set the two predecessor root phases; all remaining items are checks.
// Expressions originate solely in transactionParts, never in caller data.
export function buildOperationalAuthorityPredecessorCloseTransaction(value) {
 const {ctx}=transactionParts(value);
 const original=buildOperationalAuthorityHandoverClosedTransaction(value);
 const items=original.TransactItems.map((item,index)=>{
  if(index===0||index===7){
   const expected=exactCondition(index===0?ctx.mainOld:ctx.dlqOld,'ACTIVE');
   return {Update:{TableName:ctx.tableName,Key:index===0?ctx.mainOldKeys.root:ctx.dlqOldKeys.root,
    UpdateExpression:'SET #phase = :closed',ConditionExpression:expected.condition,
    ExpressionAttributeNames:expected.names,ExpressionAttributeValues:{...expected.values,':closed':s('CLOSED')}}};
  }
  const op=item.Update??item.Put??item.ConditionCheck;
  const check={TableName:op.TableName,Key:op.Key??{pk:op.Item.pk,sk:op.Item.sk},ConditionExpression:op.ConditionExpression};
  // Dynamo rejects unused aliases. Only aliases occurring in the fixed guard
  // survive when an update is reduced to a condition check.
  for(const [field,prefix] of [['ExpressionAttributeNames','#'],['ExpressionAttributeValues',':']]){
   const tokens=new Set(op.ConditionExpression.match(new RegExp('\\'+prefix+'[A-Za-z0-9_]+','g'))??[]);
   const entries=Object.entries(op[field]??{}).filter(([token])=>tokens.has(token));
   if(entries.length)check[field]=Object.fromEntries(entries);
  }
  return {ConditionCheck:check};
 });
 return deepFreeze({TransactItems:items});
}

export function buildOperationalAuthorityHandoverClosedObservation(value) {
	const transaction = buildOperationalAuthorityHandoverClosedTransaction(value);
	return deepFreeze({
		TransactItems: transaction.TransactItems.map((item) => {
			const operation = item.Update ?? item.Put ?? item.ConditionCheck;
			return {
				Get: {
					TableName: operation.TableName,
					Key: operation.Key ?? {
						pk: operation.Item.pk,
						sk: operation.Item.sk,
					},
				},
			};
		}),
	});
}

export function buildOperationalAuthorityHandoverReceiptObservation({
	tableName,
	handoverId,
}) {
	if (
		typeof tableName !== "string" ||
		!/^[A-Za-z0-9_.-]{3,255}$/.test(tableName) ||
		typeof handoverId !== "string" ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
			handoverId,
		)
	)
		throw unavailable();
	return deepFreeze({
		TransactItems: [
			{
				Get: {
					TableName: tableName,
					Key: { pk: s(`HANDOVER#${handoverId}`), sk: s("RECEIPT") },
				},
			},
		],
	});
}

export function recoverOperationalAuthorityHandoverClosedFromReceipt({
	receipt,
	handoverId,
	publicKey,
	expectedDigest,
}) {
	if (
		!(publicKey instanceof KeyObject) ||
		!receipt ||
		typeof receipt !== "object"
	)
		throw unavailable();
	const bytes = receipt.record_bytes?.S;
	const recordDigest = receipt.record_sha256?.S;
	if (
		receipt.pk?.S !== `HANDOVER#${handoverId}` ||
		receipt.sk?.S !== "RECEIPT" ||
		receipt.protocol?.N !== "2" ||
		typeof bytes !== "string" ||
		typeof recordDigest !== "string" ||
		createHash("sha256").update(bytes, "utf8").digest("hex") !== recordDigest
	)
		throw unavailable();
	let record;
	try {
		record = JSON.parse(bytes);
	} catch {
		throw unavailable();
	}
	if (
		!Array.isArray(record) ||
		record.length !== 4 ||
		record[0] !== "posta/operational-authority-handover-receipt/v2" ||
		typeof record[2] !== "string" ||
		typeof record[3] !== "string"
	)
		throw unavailable();
	const verified = verifyOperationalAuthorityHandoverClosed({
		envelope: { payload: record[1], signature: record[2] },
		publicKey,
		expectedDigest,
	});
	if (
		verified.payload.handoverId !== handoverId ||
		verified.signerDigest !== record[3] ||
		!exact(receipt, handoverReceipt(state(verified)).Put.Item)
	)
		throw unavailable();
	return verified;
}

function exact(actual, expected) {
	if (
		!actual ||
		typeof actual !== "object" ||
		Array.isArray(actual) ||
		Object.keys(actual).sort().join(",") !==
			Object.keys(expected).sort().join(",")
	)
		return false;
	return Object.entries(expected).every(([field, wanted]) => {
		const value = actual[field];
		const types = Object.keys(wanted);
		return (
			value &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			types.length === 1 &&
			Object.keys(value).length === 1 &&
			value[types[0]] === wanted[types[0]]
		);
	});
}

function projection(actual, expected) {
	if (!actual || typeof actual !== "object" || Array.isArray(actual))
		return false;
	return Object.entries(expected).every(([field, wanted]) => {
		const value = actual[field];
		const types = Object.keys(wanted);
		return (
			value &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			types.length === 1 &&
			Object.keys(value).length === 1 &&
			value[types[0]] === wanted[types[0]]
		);
	});
}

function expectedItems(value) {
	const { ctx, items } = transactionParts(value);
	const roots = [
		{ ...ctx.mainNewKeys.root, ...ctx.mainNew, phase: s("HANDOVER") },
		{ ...ctx.dlqNewKeys.root, ...ctx.dlqNew, phase: s("HANDOVER") },
	];
	const stateItem = {
		pk: ctx.journalPk,
		sk: s("STATE"),
		protocol: n("1"),
		installation_id: s(ctx.p.installationId),
		store_id: s(ctx.p.storeId),
		generation_id: s(ctx.p.newGenerationId),
		epoch_id: s(ctx.p.newEpochId),
		version: n(ctx.p.newGenesis.version),
		position: n(ctx.p.newGenesis.position),
		commitment: s(ctx.p.newGenesis.commitment),
		state: s("HANDOVER"),
	};
	return items.map((item, index) => {
		if (index === 0) return roots[0];
		if (index === 7) return roots[1];
		if (index === 14) return stateItem;
		if (index === 17)
			return {
				pk: ctx.queuePk,
				sk: s("LATEST_OPERATION"),
				protocol: n("4"),
				installation_id: s(ctx.p.installationId),
				state: s("HANDOVER"),
				...(ctx.p.oldDlqHead.form === "USED"
					? {
							reservation_id: s(ctx.p.oldDlqHead.reservationId),
							operation_kind: s(ctx.p.oldDlqHead.operationKind),
						}
					: {}),
			};
		if (index === 18 || index === 19) return undefined;
		if (index === 20 && ctx.p.oldDlqHead.form === "USED")
			return {
				pk: ctx.queuePk,
				sk: s(`OP#${ctx.p.oldDlqHead.reservationId}`),
				protocol: n("4"),
				installation_id: s(ctx.p.installationId),
				reservation_id: s(ctx.p.oldDlqHead.reservationId),
				operation_kind: s(ctx.p.oldDlqHead.operationKind),
				state: s("ACKNOWLEDGED"),
			};
		if (item.Put) return item.Put.Item;
		if (item.ConditionCheck) {
			if (index === 15)
				return {
					...item.ConditionCheck.Key,
					protocol: n("2"),
					record_bytes: s(
						operationalAuthorityGenerationRecordBytes(ctx.p, false).toString(
							"utf8",
						),
					),
					record_sha256: s(ctx.p.oldGenerationRecordSha256),
				};
			const identity = index < 7 ? ctx.mainOld : ctx.dlqOld;
			return { ...item.ConditionCheck.Key, ...identity };
		}
		throw unavailable();
	});
}

function result(status, handoverRecorded = false) {
	return Object.freeze({
		status,
		handoverRecorded,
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

export function inspectOperationalAuthorityHandoverClosedObservation(
	value,
	response,
) {
	const expected = expectedItems(value);
	const projected = new Set([15]);
	if (value.payload.oldDlqHead.form === "USED") projected.add(20);
	const rows = response?.Responses;
	if (
		response?.$metadata?.httpStatusCode !== 200 ||
		!Array.isArray(rows) ||
		rows.length !== expected.length ||
		Array.from({ length: expected.length }, (_, index) => index).some(
			(index) => !Object.hasOwn(rows, index),
		) ||
		rows.some(
			(row) =>
				!row ||
				typeof row !== "object" ||
				Array.isArray(row) ||
				Object.keys(row).some((field) => field !== "Item"),
		)
	)
		return result("UNCERTAIN");
	for (let index = 0; index < rows.length; index += 1) {
		const item = rows[index].Item;
		if (expected[index] === undefined) {
			if (item !== undefined) return result("DIVERGED");
		} else {
			if (item === undefined) return result("UNCERTAIN");
			const matches = projected.has(index)
				? projection(item, expected[index])
				: exact(item, expected[index]);
			if (!matches) return result("DIVERGED");
		}
	}
	return result("HANDOVER_RECORDED", true);
}

// Evaluate only the closed builder's fixed equality/absence preconditions over
// the corresponding single TransactGet. No caller-provided expression is run.
function inspectPredecessor(transaction, response, phase) {
 const uncertain=()=>Object.freeze({observed:'UNCERTAIN',admission:false,send:false});
 if(response?.$metadata?.httpStatusCode!==200||!Array.isArray(response.Responses)||response.Responses.length!==transaction.TransactItems.length)return uncertain();
 for(let i=0;i<transaction.TransactItems.length;i++){
  const spec=transaction.TransactItems[i],op=spec.Update??spec.Put??spec.ConditionCheck,row=response.Responses[i];
  if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).some(name=>name!=='Item'))return uncertain();
  const actual=row.Item,key=op.Key??{pk:op.Item.pk,sk:op.Item.sk};
  if(op.Put||op.ConditionExpression==='attribute_not_exists(pk) AND attribute_not_exists(sk)'){
   if(actual!==undefined)return uncertain();continue;
  }
  if(!actual||typeof actual!=='object'||['pk','sk'].some(name=>JSON.stringify(actual[name])!==JSON.stringify(key[name])))return uncertain();
  for(const condition of op.ConditionExpression.split(' AND ')){
   const absent=/^attribute_not_exists\(([A-Za-z_][A-Za-z_0-9]*)\)$/.exec(condition);
   if(absent){if(Object.hasOwn(actual,absent[1]))return uncertain();continue;}
   const equal=/^(#[A-Za-z0-9_]+|[A-Za-z_][A-Za-z0-9_]*) = (:[A-Za-z0-9_]+)$/.exec(condition);
   if(!equal)return uncertain();
   const name=equal[1].startsWith('#')?op.ExpressionAttributeNames?.[equal[1]]:equal[1],wanted=op.ExpressionAttributeValues?.[equal[2]];
   if(!name||!wanted||JSON.stringify(actual[name])!==JSON.stringify(wanted))return uncertain();
  }
 }
 return Object.freeze({observed:phase,admission:false,send:false});
}

export function inspectOperationalAuthorityHandoverPredecessorObservation(value,response){
 return inspectPredecessor(buildOperationalAuthorityHandoverClosedTransaction(value),response,'PREDECESSOR_CLOSED');
}
export function inspectOperationalAuthorityPredecessorActiveObservation(value,response){
 return inspectPredecessor(buildOperationalAuthorityPredecessorCloseTransaction(value),response,'PREDECESSOR_ACTIVE');
}
