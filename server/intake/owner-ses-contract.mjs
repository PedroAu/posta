// Data-only protocol shared by the sender and MAIN. The sender has its own
// role, distinct from the read-only process that produced the diagnostics.
import {capturePlainData} from '../plain-data.mjs';
import {validCampaignEmail} from '../campaign-content-contract.mjs';
import {captureProviderDiagnosticsConfig} from './provider-diagnostics-contract.mjs';
import {parseStrictJson} from './strict-json.mjs';

const invalid = () => { throw new Error('owner SES request unavailable'); };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const identifier = /^[A-Za-z0-9._:-]{1,128}$/;
function exact(input, keys) {
  const record = capturePlainData(input, keys);
  if (Object.keys(record).length !== keys.length) invalid();
  return record;
}

export function captureOwnerSesConfig(input) {
  const {protocol,diagnostics:raw,senderRoleArn} = exact(input,['protocol','diagnostics','senderRoleArn']);
  const diagnostics = captureProviderDiagnosticsConfig(raw);
  if (protocol !== 'POSTA_OWNER_SES_CONFIG_V1' ||
      diagnostics.protocol !== 'POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2' ||
      diagnostics.testEnabled !== true || diagnostics.sendEnabled !== false ||
      typeof senderRoleArn !== 'string' || senderRoleArn.length > 640 ||
      !new RegExp('^arn:aws:iam::'+diagnostics.accountId+':role/(?:[A-Za-z0-9_+=,.@-]+/)*[A-Za-z0-9_+=,.@-]{1,64}$').test(senderRoleArn) ||
      senderRoleArn.split('/').at(-1).toLowerCase() === diagnostics.roleArn.split('/').at(-1).toLowerCase()) invalid();
  return Object.freeze({protocol, diagnostics, senderRoleArn});
}

export function captureOwnerSesAttemptId(value) {
  if (typeof value !== 'string' || !uuid.test(value)) invalid();
  return value;
}

export function captureOwnerSesJob(input, config) {
  const {diagnostics} = captureOwnerSesConfig(config);
  const job = exact(input, ['id','tenant','campaign','contact','email','mode','status','token',
    'html','subject','sender','reply_to','created']);
  if (!Object.values(job).every(value => typeof value === 'string' && value.isWellFormed()) ||
      !uuid.test(job.id) || !identifier.test(job.campaign) || !identifier.test(job.contact) ||
      job.tenant !== diagnostics.tenantId || job.email !== diagnostics.ownerEmail ||
      job.mode !== 'ses-test' || job.status !== 'processing' || !/^[a-f0-9]{64}$/.test(job.token) ||
      !job.subject.startsWith('[TESTE INTERNO] ') || !job.subject.slice('[TESTE INTERNO] '.length).trim() ||
      Array.from(job.subject).length > 216 || /[\r\n]/.test(job.subject) ||
      !validCampaignEmail(job.reply_to) || job.reply_to.length > 254 ||
      !job.html.trim() || Buffer.byteLength(job.html) > 4 * 1024 * 1024 ||
      Buffer.byteLength(JSON.stringify(job)) > 5 * 1024 * 1024 ||
      !Number.isFinite(Date.parse(job.created)) || new Date(job.created).toISOString() !== job.created) invalid();
  const sender = exact(parseStrictJson(Buffer.from(job.sender),{maxBytes:1024,maxDepth:2}),['name','address']);
  if (typeof sender.name !== 'string' || !sender.name.trim() || Array.from(sender.name).length > 100 ||
      /[\r\n]/.test(sender.name) || sender.address !== diagnostics.sender) invalid();
  return job;
}
