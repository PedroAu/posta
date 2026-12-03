// Pure validation for a DynamoDB table identity.  This leaf deliberately has
// no AWS SDK dependency so transaction/recovery code can validate signed
// anchors without pulling the network client into its bundle.
import { types } from "node:util";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const name = /^[A-Za-z0-9_.-]{3,255}$/;

export function captureFreshnessTableAnchor(value) {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		types.isProxy(value) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(value))
	)
		throw new Error("table inspection unavailable");
	const fields = Object.getOwnPropertyDescriptors(value);
	const expected = ["account", "region", "tableName", "tableId"];
	if (
		Reflect.ownKeys(fields).length !== expected.length ||
		expected.some((key) => !fields[key] || !("value" in fields[key]))
	)
		throw new Error("table inspection unavailable");
	const anchor = Object.fromEntries(
		expected.map((key) => [key, fields[key].value]),
	);
	if (
		typeof anchor.account !== "string" ||
		!/^[0-9]{12}$/.test(anchor.account) ||
		typeof anchor.region !== "string" ||
		!/^[a-z0-9-]{3,32}$/.test(anchor.region) ||
		typeof anchor.tableName !== "string" ||
		!name.test(anchor.tableName) ||
		typeof anchor.tableId !== "string" ||
		!uuid.test(anchor.tableId)
	)
		throw new Error("table inspection unavailable");
	return Object.freeze(anchor);
}
