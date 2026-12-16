// Format only. No database access, authority, selection or grant.
import { capturePlainData } from '../plain-data.mjs';

const pins = Object.freeze({
  storeId: 'main',
  schemaVersion: '0019',
  checkpointVersion: 2,
  planSha256: 'c629cc6c706cb25253a7a64a17f87d23cec6403c2341ab43aad4a235aa2ec068',
  catalogueSha256: 'f4b3ee8336e76a7fded887699c9716589c6de3ccf6950dc7b92ebbef38bc7084',
});
const ids = ['installationId', 'tenantId', 'generationId', 'epochId', 'policyVersion'];
const fields = [...ids, 'storeId', 'mainDev', 'mainIno', 'actor', 'campaign',
  'schemaVersion', 'checkpointVersion', 'planSha256', 'catalogueSha256', 'anchorSha256', 'originSha256'];
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const uint64 = value => matches(value, /^(0|[1-9][0-9]{0,19})$/) && BigInt(value) < (1n << 64n);

export function captureOwnerRevisionSelection(input) {
  const value = capturePlainData(input, fields);
  if (Object.keys(value).length !== fields.length ||
      Object.keys(pins).some(key => value[key] !== pins[key]) ||
      !ids.every(key => matches(value[key], /^[A-Za-z0-9._-]{1,128}$/)) ||
      !uint64(value.mainDev) || !uint64(value.mainIno) || value.mainIno === '0' ||
      !['actor', 'campaign'].every(key => matches(value[key], /^[A-Za-z0-9._:-]{1,128}$/)) ||
      !['anchorSha256', 'originSha256'].every(key => matches(value[key], /^[a-f0-9]{64}$/))) {
    throw new Error('Seleção de revisão do titular inválida.');
  }
  return Object.freeze(Object.fromEntries(fields.map(key => [key, value[key]])));
}

// The sealed destination remains evidence. Its inode must never become the
// mutable WAL database. The selection itself does not prove file ownership.
export function captureOwnerRevisionLiveSelection(input) {
  const {archive, activeMainDev, activeMainIno} =
    capturePlainData(input, ['archive', 'activeMainDev', 'activeMainIno']);
  const sealed = captureOwnerRevisionSelection(archive);
  if (!uint64(activeMainDev) || !uint64(activeMainIno) || activeMainIno === '0' ||
      (activeMainDev === sealed.mainDev && activeMainIno === sealed.mainIno)) {
    throw new Error('Identidade física do MAIN ativo inválida.');
  }
  return Object.freeze({archive:sealed, activeMainDev, activeMainIno});
}
