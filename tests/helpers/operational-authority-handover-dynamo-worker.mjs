import { readFileSync } from "node:fs";
import {
	DynamoDBClient,
	TransactWriteItemsCommand,
} from "@aws-sdk/client-dynamodb";

const [endpoint, requestPath] = process.argv.slice(2);
if (
	!/^http:\/\/(?:dynamo|127\.0\.0\.1|localhost):[0-9]{2,5}$/.test(
		endpoint ?? "",
	) ||
	!requestPath
)
	throw new Error("local handover worker unavailable");
const request = JSON.parse(readFileSync(requestPath, "utf8"));
const client = new DynamoDBClient({
	endpoint,
	region: "us-east-2",
	credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic" },
	maxAttempts: 1,
});
let started = false;
process.on("message", async (message) => {
	if (started || message !== "go") return;
	started = true;
	try {
		await client.send(new TransactWriteItemsCommand(request));
		process.send?.({ outcome: "COMMITTED" });
	} catch (error) {
		process.send?.({
			outcome:
				error?.name === "TransactionCanceledException" ? "REJECTED" : "ERROR",
		});
	} finally {
		client.destroy();
		process.disconnect?.();
	}
});
process.send?.({ status: "READY" });
