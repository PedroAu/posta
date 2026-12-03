// Read-only candidate inspection. The caller must obtain the expected identity
// from an independent, authenticated and rollback-resistant anchor. Neither a
// matching description nor this function establishes such an anchor, table
// freshness, a fence, authorization, admission or permission to ACK.
import { DescribeTableCommand } from "@aws-sdk/client-dynamodb";
import { captureFreshnessTableAnchor } from "./freshness-table-anchor.mjs";

export { captureFreshnessTableAnchor } from "./freshness-table-anchor.mjs";

/** Internal client seam; a matching result is an observation only. */
export async function inspectFreshnessTable({ client, anchor, timeoutMs }) {
	const expected = captureFreshnessTableAnchor(anchor);
	if (
		!client ||
		typeof client.send !== "function" ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 300000
	)
		throw new Error("table inspection unavailable");
	const unknown = () =>
		Object.freeze({
			matches: false,
			clean: false,
			admission: false,
			ack: false,
		});
	const controller = new AbortController();
	let timer;
	try {
		const response = await Promise.race([
			Promise.resolve().then(() =>
				client.send(
					new DescribeTableCommand({ TableName: expected.tableName }),
					{ abortSignal: controller.signal },
				),
			),
			new Promise((_, reject) => {
				timer = setTimeout(() => {
					controller.abort();
					reject(new Error("timeout"));
				}, timeoutMs);
			}),
		]);
		const table = response?.Table;
		const schema = table?.KeySchema;
		const attributes = table?.AttributeDefinitions;
		const matches =
			response?.$metadata?.httpStatusCode === 200 &&
			table?.TableName === expected.tableName &&
			table?.TableId === expected.tableId &&
			table?.TableArn ===
				`arn:aws:dynamodb:${expected.region}:${expected.account}:table/${expected.tableName}` &&
			table?.TableStatus === "ACTIVE" &&
			table?.DeletionProtectionEnabled === true &&
			Array.isArray(schema) &&
			schema.length === 2 &&
			schema.some(
				(item) => item?.AttributeName === "pk" && item?.KeyType === "HASH",
			) &&
			schema.some(
				(item) => item?.AttributeName === "sk" && item?.KeyType === "RANGE",
			) &&
			Array.isArray(attributes) &&
			attributes.length === 2 &&
			attributes.some(
				(item) => item?.AttributeName === "pk" && item?.AttributeType === "S",
			) &&
			attributes.some(
				(item) => item?.AttributeName === "sk" && item?.AttributeType === "S",
			);
		return Object.freeze({
			matches: !!matches,
			clean: false,
			admission: false,
			ack: false,
		});
	} catch {
		return unknown();
	} finally {
		clearTimeout(timer);
	}
}
