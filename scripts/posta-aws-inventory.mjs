#!/usr/bin/env node
// Read-only inventory. It never runs commands on the instance, reads secrets,
// creates resources or grants permission to deploy/send.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const ACCOUNT = "620444453976";
const REGION = "us-east-2";
const INSTANCE = "i-088289af2e249c75e";
const TOPIC = `arn:aws:sns:${REGION}:${ACCOUNT}:posta-ses-events`;
const SUBSCRIPTION = `${TOPIC}:cc3abf70-d466-4d4f-8324-992678b91d8c`;
const operations = Object.freeze({
  identity: ["sts", "get-caller-identity"],
  hostStack: ["cloudformation", "describe-stacks", "--stack-name", "posta-host"],
  eventsStack: ["cloudformation", "describe-stacks", "--stack-name", "posta-events"],
  host: ["ec2", "describe-instances", "--instance-ids", INSTANCE],
  ssm: ["ssm", "describe-instance-information", "--filters", `Key=InstanceIds,Values=${INSTANCE}`],
  sesAccount: ["sesv2", "get-account"],
  sesIdentity: ["sesv2", "get-email-identity", "--email-identity", "rhcursos.com.br"],
  sesDestinations: ["sesv2", "get-configuration-set-event-destinations", "--configuration-set-name", "posta-marketing"],
  snsSubscription: ["sns", "get-subscription-attributes", "--subscription-arn", SUBSCRIPTION],
});

function unavailable(reason) { return { value: null, reason }; }
function result(value) { return { value, reason: null }; }
const stringOrNull = (value) => typeof value === "string" && value.length > 0 ? value : null;
const numberOrNull = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const booleanStringOrNull = (value) => value === "true" || value === "false" ? value : null;
function filterPolicyPresent(value) {
  if (typeof value !== "string") return null;
  try {
    const policy = JSON.parse(value);
    return policy !== null && typeof policy === "object" && !Array.isArray(policy) ? Object.keys(policy).length > 0 : null;
  } catch { return null; }
}
function summarize(value) {
  const incomplete = Object.entries(value).filter(([, item]) => item === null).map(([key]) => key);
  return incomplete.length ? { value, reason: "incomplete_response", incomplete_fields: incomplete } : result(value);
}
function errorReason(error) {
  const message = String(error?.stderr ?? error?.message ?? "");
  if (/expired|reauthenticate|expiredtoken|invalidclienttoken/i.test(message)) return "credentials_expired";
  if (/accessdenied|unauthorized|not authorized/i.test(message)) return "access_denied";
  if (/timed?\s*out|timeout|abort/i.test(message) || error?.killed) return "timeout";
  return "query_failed";
}
function stack(value) {
  const items = value?.Stacks;
  if (!Array.isArray(items) || items.length !== 1 || typeof items[0].StackStatus !== "string") return null;
  return items[0];
}

// query is a private/test seam; the CLI below supplies only the fixed allowlist.
export async function collectPostaAwsInventory({ query, now = () => new Date() }) {
  if (typeof query !== "function" || typeof now !== "function") throw new Error("Invalid inventory configuration");
  const date = now();
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) throw new Error("Invalid clock");
  const fields = ["host_stack", "events_stack", "instance", "ssm", "ses_account", "ses_identity", "ses_destination", "sns_subscription"];
  const report = { version: 1, checked_at_utc: date.toISOString(), region: REGION, account_verified: false,
    checks: Object.fromEntries(fields.map((field) => [field, unavailable("identity_not_verified")])),
    authority: unavailable("not_configured_or_verified"),
    runtime: unavailable("no_remote_commands_executed"),
    production_ready: false,
    limitations: ["No host commands, database, send gates, backups, fencing or authority were verified.", "Successful AWS metadata queries do not authorize deployment or sending."] };
  let identity;
  try { identity = await query("identity"); }
  catch (error) { report.identity = unavailable(errorReason(error)); return report; }
  if (typeof identity?.Account !== "string") { report.identity = unavailable("unexpected_response"); return report; }
  if (identity.Account !== ACCOUNT) { report.identity = unavailable("account_mismatch"); return report; }
  report.identity = result("expected_account");
  report.account_verified = true;
  async function check(field, name, transform) {
    try { const transformed = transform(await query(name)); report.checks[field] = transformed === null ? unavailable("unexpected_response") : summarize(transformed); }
    catch (error) { report.checks[field] = unavailable(errorReason(error)); }
  }
  await Promise.all([
    check("host_stack", "hostStack", (v) => { const s = stack(v); if (!s) return null; const id = s.Outputs?.find((x) => x.OutputKey === "InstanceId")?.OutputValue; return { status: s.StackStatus, historical_instance_matches: typeof id === "string" ? id === INSTANCE : null }; }),
    check("events_stack", "eventsStack", (v) => { const s = stack(v); if (!s) return null; const topic = s.Outputs?.find((x) => x.OutputKey === "TopicArn")?.OutputValue; return { status: s.StackStatus, historical_topic_matches: typeof topic === "string" ? topic === TOPIC : null }; }),
    check("instance", "host", (v) => { const instances = v?.Reservations?.flatMap((x) => x.Instances ?? []); if (!Array.isArray(instances) || instances.length !== 1 || instances[0].InstanceId !== INSTANCE) return null; const x = instances[0]; return { state: stringOrNull(x.State?.Name), type: stringOrNull(x.InstanceType), architecture: stringOrNull(x.Architecture) }; }),
    check("ssm", "ssm", (v) => { const rows = v?.InstanceInformationList; if (!Array.isArray(rows) || rows.some((x) => typeof x?.InstanceId !== "string")) return null; const match = rows.filter((x) => x.InstanceId === INSTANCE); if (match.length > 1) return null; return { registered: match.length === 1, ping_status: stringOrNull(match[0]?.PingStatus) }; }),
    check("ses_account", "sesAccount", (v) => typeof v?.ProductionAccessEnabled === "boolean" && typeof v?.SendingEnabled === "boolean" ? { production_access: v.ProductionAccessEnabled, sending_enabled: v.SendingEnabled, quota_24h: numberOrNull(v.SendQuota?.Max24HourSend), max_rate_per_second: numberOrNull(v.SendQuota?.MaxSendRate) } : null),
    check("ses_identity", "sesIdentity", (v) => typeof v?.VerifiedForSendingStatus === "boolean" ? { verified_for_sending: v.VerifiedForSendingStatus, dkim_status: stringOrNull(v.DkimAttributes?.Status) } : null),
    check("ses_destination", "sesDestinations", (v) => {
      if (!Array.isArray(v?.EventDestinations)) return null;
      if (v.EventDestinations.some((x) => !x || typeof x.Enabled !== "boolean" || !Array.isArray(x.MatchingEventTypes) || x.MatchingEventTypes.some((t) => typeof t !== "string") || (x.SnsDestination !== undefined && typeof x.SnsDestination?.TopicArn !== "string"))) return { matching_enabled_sns: null, event_types: null };
      const matching = v.EventDestinations.filter((x) => x.Enabled === true && x.SnsDestination?.TopicArn === TOPIC);
      return { matching_enabled_sns: matching.length > 0, event_types: [...new Set(matching.flatMap((x) => x.MatchingEventTypes))].sort() };
    }),
    check("sns_subscription", "snsSubscription", (v) => { const a = v?.Attributes; if (!a || typeof a !== "object" || Array.isArray(a)) return null; return { topic_matches: typeof a.TopicArn === "string" ? a.TopicArn === TOPIC : null, protocol: stringOrNull(a.Protocol), endpoint_matches: typeof a.Endpoint === "string" ? a.Endpoint === "https://posta.rhcursos.com.br/webhooks/ses" : null, pending_confirmation: booleanStringOrNull(a.PendingConfirmation), raw_message_delivery: booleanStringOrNull(a.RawMessageDelivery), filter_policy_present: filterPolicyPresent(a.FilterPolicy) }; }),
  ]);
  return report;
}

async function main(args) {
  if (args.length !== 2 || args[0] !== "--profile" || !/^[A-Za-z0-9_.-]{1,64}$/.test(args[1])) throw new Error("Use --profile <AWS profile>");
  const profile = args[1];
  const query = async (name) => {
    if (!Object.hasOwn(operations, name)) throw new Error("Unknown operation");
    const { stdout } = await execFileAsync("aws", [...operations[name], "--profile", profile, "--region", REGION, "--output", "json", "--no-cli-pager", "--no-cli-auto-prompt", "--cli-connect-timeout", "5", "--cli-read-timeout", "5"], {
      timeout: 15000, maxBuffer: 1024 * 1024, env: { ...process.env, AWS_PAGER: "", AWS_EC2_METADATA_DISABLED: "true", AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: "true", AWS_MAX_ATTEMPTS: "1" },
    });
    return JSON.parse(stdout);
  };
  const report = await collectPostaAwsInventory({ query });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.account_verified || Object.values(report.checks).some((x) => x.reason)) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(() => { process.stderr.write("Inventory unavailable.\n"); process.exitCode = 1; });
}
