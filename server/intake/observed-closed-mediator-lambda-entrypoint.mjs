// Separate entrypoint so the Operational v2 ZIP never bundles the DynamoDB
// SDK. This phase remains closed and exposes the same canonical 503 handler.
import { createObservedClosedPackagedHandler } from "./operational-mediator-lambda-bootstrap.mjs";
import { observeOperationalV2DynamoClosedInternally } from "./operational-v2-dynamo-observed-closed.mjs";

export const handler = createObservedClosedPackagedHandler(
	observeOperationalV2DynamoClosedInternally,
);
