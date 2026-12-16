import {createHash} from 'node:crypto';

// Shared by the receipt writer and the independent full MAIN journal audit.
// The same scoped UUID names both a commit and its alternative cancellation.
export function campaignRevisionAuthorityId(installationId, storeId, tenant, actor, campaign, operationId) {
  return createHash('sha256').update(JSON.stringify([
    'posta/campaign-revision/authority/v1', installationId, storeId, tenant, actor, campaign, operationId,
  ])).digest('hex');
}

// The exact 0019 schema fixes every column's storage class. Keep NULL
// distinct from empty bytes, and do not let SQLite text decoding truncate
// an embedded NUL in either a scope component or a historical receipt.
const columns = ['tenant','actor','campaign','operation_id','authority_id','contract_version',
  'action','request_digest','finished_at','status','revision_id','approval_id','idempotent','reject_code'];
const projection = columns.map(name =>
  `CASE WHEN "${name}" IS NULL THEN NULL ELSE hex("${name}") END AS "${name}"`).join(',');
export function* campaignRevisionReceiptBindings(db, installationId, storeId) {
  const query = `SELECT ${projection} FROM main.campaign_revision_receipts NOT INDEXED`;
  for (const row of db.prepare(query).iterate()) {
    const [tenant, actor, campaign, operation, authority] = columns.slice(0,5).map(name => {
      const bytes = Buffer.from(row[name], 'hex');
      const value = bytes.toString('ascii');
      if (!bytes.equals(Buffer.from(value,'ascii'))) throw new Error('Invalid receipt scope');
      return value;
    });
    if (authority !== campaignRevisionAuthorityId(installationId, storeId, tenant, actor, campaign, operation))
      throw new Error('Invalid receipt binding');
    yield [authority,createHash('sha256').update(JSON.stringify(row)).digest('hex')];
  }
}
