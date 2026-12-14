import {capturePlainData} from './plain-data.mjs';
import {normalizeApprovalWindow} from './campaign-approval-contract.mjs';
import {parseStoredCampaign} from './campaign-content-contract.mjs';
import {parseStrictJson} from './intake/strict-json.mjs';

export const campaignRevisionInspectOperation = 'campaign.revision.inspect';
export const campaignRevisionInspectionTooLarge = 'inspection_too_large';
// 80 blocks × (10,000 content + 2,000 URL + 100 ID) × up to six
// bytes per escaped JSON character, plus the remaining public fields.
export const campaignRevisionInspectionMaximum = 6 * 1024 * 1024;
export const validCampaignRevisionInspectId = value =>
  typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);

const unavailable = () => new Error('campaign revision inspection unavailable');
const isString = value => typeof value === 'string';
const nullableString = value => value === null || isString(value);
const hash = value => isString(value) && /^[a-f0-9]{64}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;

function exact(input, fields) {
  const data = capturePlainData(input, fields);
  if (Object.keys(data).length !== fields.length) throw unavailable();
  return data;
}

export function validateCampaignRevisionInspection(input, revision) {
  const data = exact(input, [
    'id', 'versionHash', 'audienceHash', 'window', 'content', 'footer', 'checks', 'counts',
    'invalidatedAt', 'invalidationReason', 'approval', 'current', 'windowState',
  ]);
  const window = exact(data.window, ['purpose', 'windowStart', 'windowEnd']);
  const normalizedWindow = normalizeApprovalWindow(window);
  const content = exact(data.content, [
    'name', 'subject', 'preheader', 'senderName', 'senderEmail', 'replyTo', 'audienceMode',
    'audienceName', 'segment', 'blocks',
  ]);
  if (!Array.isArray(content.blocks)) throw unavailable();
  for (const block of content.blocks) {
    if (!Object.values(exact(block, ['id', 'type', 'content', 'url', 'color'])).every(isString)) throw unavailable();
  }
  // The display projection omits the address list required by the persisted
  // parser for fixed audiences. Validate the shared fields without that list.
  parseStoredCampaign({...content, audienceMode: 'segment'});
  const footer = exact(data.footer, ['company', 'address']);
  const counts = exact(data.counts, ['requested', 'eligible', 'excluded']);
  if (data.id !== revision || !hash(data.versionHash) || !hash(data.audienceHash) ||
      window.windowStart !== normalizedWindow.windowStart || window.windowEnd !== normalizedWindow.windowEnd ||
      !['fixed', 'segment'].includes(content.audienceMode) || !Object.values(footer).every(isString) ||
      !Array.isArray(data.checks) || !Object.values(counts).every(count) ||
      !nullableString(data.invalidatedAt) || !nullableString(data.invalidationReason) ||
      typeof data.current !== 'boolean' || !['before', 'active', 'expired'].includes(data.windowState)) {
    throw unavailable();
  }
  for (const check of data.checks) {
    const {label, ok} = exact(check, ['label', 'ok']);
    if (!isString(label) || typeof ok !== 'boolean') throw unavailable();
  }
  if (data.approval !== null) {
    const {id, actor, approved_at, invalidated_at, invalidation_reason} = exact(data.approval, [
      'id', 'actor', 'approved_at', 'invalidated_at', 'invalidation_reason',
    ]);
    if (![id, actor, approved_at].every(isString) || !nullableString(invalidated_at) || !nullableString(invalidation_reason)) throw unavailable();
  }
  return data;
}

export function readCampaignRevisionInspection(result, revision) {
  const {inspection} = exact(result, ['inspection']);
  if (!isString(inspection) || inspection === campaignRevisionInspectionTooLarge) throw unavailable();
  const data = parseStrictJson(Buffer.from(inspection), {maxBytes: campaignRevisionInspectionMaximum, maxDepth: 5});
  return validateCampaignRevisionInspection(data, revision);
}
