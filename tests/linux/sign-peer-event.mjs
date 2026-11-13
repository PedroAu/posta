// Used only by the disposable VM. No certificate or key is checked in.
import { readFileSync } from "node:fs";
import { sign } from "node:crypto";
import { snsStringToSign } from "../../server/ses-events.mjs";
const event = {
  Type: "Notification", MessageId: "fixture-message", Message: '{"fixture":"service-event"}',
  TopicArn: "arn:aws:sns:us-east-2:123456789012:fixture", Timestamp: new Date().toISOString(), SignatureVersion: "2",
  SigningCertURL: "https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem",
};
event.Signature = sign("RSA-SHA256", Buffer.from(snsStringToSign(event)), readFileSync(process.argv[2])).toString("base64");
process.stdout.write(JSON.stringify(event));
