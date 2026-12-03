import { SESv2Client } from "@aws-sdk/client-sesv2";
import { SNSClient } from "@aws-sdk/client-sns";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { createEmailProviderCore } from "./provider-diagnostics-core.mjs";
export { publicHttps } from "./provider-diagnostics-core.mjs";

export function createEmailProvider(env, options = {}) {
  const config = {
    region: env.AWS_REGION || "us-east-2",
    maxAttempts: 1,
    credentials: fromNodeProviderChain(
      env.AWS_PROFILE ? { profile: env.AWS_PROFILE } : {},
    ),
    requestHandler: { connectionTimeout: 5000, requestTimeout: 10000 },
  };
  return createEmailProviderCore(env, {
    sesClient: options.sesClient,
    snsClient: options.snsClient,
    defaultSes: () => new SESv2Client(config),
    defaultSns: () => new SNSClient(config),
  });
}
