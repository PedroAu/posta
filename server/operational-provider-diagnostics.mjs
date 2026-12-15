// Fixed read-only SDK construction, exclusive to the isolated diagnostics role.
import { SESv2Client } from "@aws-sdk/client-sesv2";
import { SNSClient } from "@aws-sdk/client-sns";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import { capturePlainData } from "./plain-data.mjs";
import { createEmailProviderCore } from "./provider-diagnostics-core.mjs";
import { captureProviderDiagnosticsConfig, createProviderDiagnosticsEngine } from "./operational-provider-diagnostics-engine.mjs";

export function createOperationalProviderDiagnostics(configInput, credentialInput, ...unexpected) {
  if (unexpected.length) throw new Error("provider diagnostics unavailable");
  const config = captureProviderDiagnosticsConfig(configInput);
  const credentials = capturePlainData(credentialInput, ["accessKeyId", "secretAccessKey", "sessionToken", "expiration"]);
  if (Object.keys(credentials).length !== 4 || typeof credentials.accessKeyId !== "string" ||
      !/^ASIA[A-Z0-9]{16}$/.test(credentials.accessKeyId) || typeof credentials.secretAccessKey !== "string" ||
      !/^[A-Za-z0-9/+=]{40}$/.test(credentials.secretAccessKey) || typeof credentials.sessionToken !== "string" ||
      !/^[A-Za-z0-9/+=]{1,8192}$/.test(credentials.sessionToken) || typeof credentials.expiration !== "string" ||
      !Number.isFinite(Date.parse(credentials.expiration)) || Date.parse(credentials.expiration) <= Date.now())
    throw new Error("provider diagnostics unavailable");
  const expiration = Date.parse(credentials.expiration);
  const credentialProvider = async () => {
    if (Date.now() >= expiration) throw new Error("provider diagnostics unavailable");
    return { accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey,
      sessionToken: credentials.sessionToken, expiration: new Date(expiration) };
  };
  const base = { region: config.region, credentials: credentialProvider, maxAttempts: 1,
    useFipsEndpoint: false, useDualstackEndpoint: false,
    requestHandler: { connectionTimeout: 5000, requestTimeout: 10000 } };
  const ses = new SESv2Client({ ...base, endpoint: `https://email.${config.region}.amazonaws.com` });
  const sns = new SNSClient({ ...base, endpoint: `https://sns.${config.region}.amazonaws.com` });
  const sts = new STSClient({ ...base, endpoint: `https://sts.${config.region}.amazonaws.com` });
  const provider = createEmailProviderCore({ EMAIL_PROVIDER: "ses", AWS_REGION: config.region,
    VERIFIED_SENDER_EMAIL: config.sender, SES_IDENTITY: config.identity,
    APP_URL: config.appUrl, SES_OWNER_EMAIL: config.ownerEmail,
    SEND_ENABLED: String(config.sendEnabled), TEST_SEND_ENABLED: String(config.testEnabled === true),
    SES_CONFIGURATION_SET: config.configurationSet, SES_SNS_TOPIC_ARN: config.topicArn,
    SES_SNS_SUBSCRIPTION_ARN: config.subscriptionArn }, { sesClient: ses, snsClient: sns });
  const engine = createProviderDiagnosticsEngine(config, provider, () =>
    sts.send(new GetCallerIdentityCommand({}), { abortSignal: AbortSignal.timeout(12000) }));
  let closed = false;
  return Object.freeze({
    refresh: () => {
      if (closed) throw new Error("provider diagnostics unavailable");
      return engine.refresh();
    },
    close: () => { closed = true; ses.destroy(); sns.destroy(); sts.destroy(); },
  });
}
