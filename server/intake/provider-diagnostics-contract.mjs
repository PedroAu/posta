// Pure diagnostic configuration/binding contract; no AWS SDK or transport.
import { capturePlainData } from "../plain-data.mjs";

const fields = ["protocol", "installationId", "generationId", "epochId", "tenantId",
  "sender", "region", "accountId", "roleArn", "identity", "configurationSet",
  "topicArn", "subscriptionArn", "appUrl", "ownerEmail", "sendEnabled", "providerMode"];
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const email = /^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$/;
const unavailable = () => new Error("provider diagnostics unavailable");
function exact(value, keys) {
  const result = capturePlainData(value, keys);
  if (Object.keys(result).length !== keys.length) throw unavailable();
  return result;
}
export function captureProviderDiagnosticsConfig(value) {
  const data = capturePlainData(value);
  // The original campaign diagnostic cannot authorize a technical transmission.
  const testOnly = data.protocol === "POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2";
  const config = exact(data, testOnly ? [...fields, "testEnabled"] : fields);
  if (testOnly && (typeof config.testEnabled !== "boolean" || config.sendEnabled !== false)) throw unavailable();
  if ((!testOnly && config.protocol !== "POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V1") ||
      !["installationId", "generationId", "epochId"].every((key) => typeof config[key] === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(config[key])) ||
      typeof config.tenantId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(config.tenantId) ||
      !["sender", "ownerEmail"].every((key) => typeof config[key] === "string" && config[key].length <= 254 && email.test(config[key])) ||
      config.ownerEmail !== config.ownerEmail.toLowerCase() ||
      typeof config.region !== "string" || !/^[a-z]{2}(?:-[a-z]+)+-[1-9]$/.test(config.region) ||
      typeof config.accountId !== "string" || !/^\d{12}$/.test(config.accountId) ||
      typeof config.roleArn !== "string" || !new RegExp(`^arn:aws:iam::${config.accountId}:role/[A-Za-z0-9_+=,.@/-]{1,512}$`).test(config.roleArn) ||
      typeof config.identity !== "string" || !/^[A-Za-z0-9@._+-]{1,254}$/.test(config.identity) ||
      !(config.identity === config.sender || config.sender.toLowerCase().endsWith(`@${config.identity.toLowerCase()}`)) ||
      typeof config.configurationSet !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(config.configurationSet) ||
      typeof config.topicArn !== "string" || !new RegExp(`^arn:aws:sns:${config.region}:${config.accountId}:[A-Za-z0-9_-]{1,256}$`).test(config.topicArn) ||
      typeof config.subscriptionArn !== "string" || !config.subscriptionArn.startsWith(config.topicArn + ":") ||
      !uuid.test(config.subscriptionArn.slice(config.topicArn.length + 1)) ||
      typeof config.sendEnabled !== "boolean" || config.providerMode !== "ses") throw unavailable();
  if (typeof config.appUrl !== "string") throw unavailable();
  let url;
  try { url = new URL(config.appUrl); } catch { throw unavailable(); }
  if (typeof config.appUrl !== "string" || url.origin !== config.appUrl || url.protocol !== "https:" ||
      url.username || url.password || !url.hostname.includes(".") || /(^|\.)(localhost|local|internal)$/.test(url.hostname) ||
      /^[\d.]+$/.test(url.hostname) || url.hostname.startsWith("[")) throw unavailable();
  return Object.freeze(config);
}
export function providerDiagnosticBinding(config) {
  const bound = config.protocol === "POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2" ? [...fields, "testEnabled"] : fields;
  return Object.freeze(Object.fromEntries(bound.filter((key) => key !== "protocol").map((key) => [key, config[key]])));
}

