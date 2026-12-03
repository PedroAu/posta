// Separate immutable AttestedClosed entrypoint. It performs only witness and
// DynamoDB reads and returns a challenge-bound closed attestation.
import { createAttestedClosedPackagedHandler } from "./operational-attested-closed-lambda-bootstrap.mjs";
import { observeOperationalV2DynamoClosedInternally } from "./operational-v2-dynamo-observed-closed.mjs";

export const handler = createAttestedClosedPackagedHandler(
	observeOperationalV2DynamoClosedInternally,
);
