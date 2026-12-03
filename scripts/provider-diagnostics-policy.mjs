// Produce a reviewable policy document only. This module does not call AWS.
import { captureProviderDiagnosticsConfig } from "../server/operational-provider-diagnostics-engine.mjs";

export function buildProviderDiagnosticsReadOnlyPolicy(input) {
  const config = captureProviderDiagnosticsConfig(input);
  const actions = ["ses:GetAccount", "ses:GetEmailIdentity", "ses:GetConfigurationSetEventDestinations",
    "sns:GetSubscriptionAttributes", "sts:GetCallerIdentity"];
  const region = { StringEquals: { "aws:RequestedRegion": config.region } };
  return {
    Version: "2012-10-17",
    Statement: [
      { Sid: "ReadConfiguredAccount", Effect: "Allow", Action: "ses:GetAccount", Resource: "*", Condition: region },
      { Sid: "ReadConfiguredIdentity", Effect: "Allow", Action: "ses:GetEmailIdentity",
        Resource: `arn:aws:ses:${config.region}:${config.accountId}:identity/${config.identity}`, Condition: region },
      { Sid: "ReadConfiguredEventDestinations", Effect: "Allow", Action: "ses:GetConfigurationSetEventDestinations",
        Resource: `arn:aws:ses:${config.region}:${config.accountId}:configuration-set/${config.configurationSet}`, Condition: region },
      { Sid: "ReadConfiguredSubscription", Effect: "Allow", Action: "sns:GetSubscriptionAttributes",
        Resource: config.topicArn, Condition: region },
      { Sid: "ReadCredentialIdentity", Effect: "Allow", Action: "sts:GetCallerIdentity", Resource: "*", Condition: region },
      { Sid: "DenyTransmission", Effect: "Deny", Action: ["ses:Send*", "sns:Publish", "sns:PublishBatch"], Resource: "*" },
      { Sid: "DenyOutsideDiagnosticActions", Effect: "Deny", NotAction: actions, Resource: "*" },
    ],
  };
}
