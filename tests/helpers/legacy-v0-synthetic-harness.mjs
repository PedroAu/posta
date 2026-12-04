// Story 1.1.2: test-only oracle for disposable V0 fixtures. No conversion,
// materialization, production source path, authority or selection interface.
import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex');
const identifier = value => {
  if (!/^[a-z_][a-z0-9_]*$/i.test(value)) throw new Error('invalid test identifier');
  return `"${value}"`;
};

export function parseColumnMap(csv) {
  const lines = csv.trimEnd().split(/\r?\n/);
  const header = 'source_table,source_column,sqlite_type,not_null,pk,target_table,target_column,disposition,rule_id,oracle';
  if (lines.shift() !== header) throw new Error('column map header mismatch');
  const rows = lines.map(line => {
    const parts = line.split(',');
    if (parts.length !== 10) throw new Error('column map row mismatch');
    return Object.fromEntries(header.split(',').map((key, index) => [key, parts[index]]));
  });
  if (rows.length !== 53 || new Set(rows.map(row => `${row.source_table}.${row.source_column}`)).size !== 53) {
    throw new Error('column map coverage mismatch');
  }
  return rows;
}

export function typedSyntheticBags(db, columns) {
  const grouped = new Map();
  for (const row of columns) {
    if (!grouped.has(row.source_table)) grouped.set(row.source_table, []);
    grouped.get(row.source_table).push(row);
  }
  return Object.fromEntries([...grouped].sort(([a], [b]) => a.localeCompare(b)).map(([table, fields]) => {
    const expressions = fields.flatMap(row => [
      `typeof(${identifier(row.source_column)})`,
      `hex(CAST(${identifier(row.source_column)} AS BLOB))`,
    ]);
    const statement = db.prepare(`SELECT ${expressions.join(',')} FROM ${identifier(table)}`);
    statement.setReturnArrays(true);
    const bags = statement.all().map(row => JSON.stringify(row)).sort();
    return [table, { rows:bags.length, sha256:digest(JSON.stringify(bags)) }];
  }));
}

export function inspectSyntheticV0(db, inventory, columns) {
  const reasons = [];
  const objects = db.prepare("SELECT type,name,tbl_name,sql FROM main.sqlite_schema ORDER BY type,name,tbl_name").all();
  const expectedObjects = inventory.source.objects.map(row =>
    [row.type, row.name, row.table, row.sqlSha256]);
  const actualObjects = objects.map(row =>
    [row.type, row.name, row.tbl_name, row.sql === null ? null : digest(row.sql)]);
  if (JSON.stringify(actualObjects) !== JSON.stringify(expectedObjects)) reasons.push('catalog_mismatch');
  if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') reasons.push('integrity_failed');
  if (db.prepare('PRAGMA foreign_key_check').get()) reasons.push('foreign_key_failed');

  const expectedTables = new Map(inventory.source.tables.map(row => [row.name, row]));
  for (const [name, expected] of expectedTables) {
    if (!objects.some(row => row.type === 'table' && row.name === name)) continue;
    const actual = db.prepare(`PRAGMA table_xinfo(${identifier(name)})`).all()
      .map(row => ({ name:row.name, type:row.type, notnull:row.notnull,
        pk:row.pk, hidden:row.hidden, default:row.dflt_value }));
    if (JSON.stringify(actual) !== JSON.stringify(expected.columns)) reasons.push('column_mismatch');
  }
  const expectedKeys = new Set(inventory.source.tables.flatMap(row =>
    row.columns.map(column => `${row.name}.${column.name}`)));
  const mappedKeys = new Set(columns.map(row => `${row.source_table}.${row.source_column}`));
  if (expectedKeys.size !== 53 || mappedKeys.size !== 53 ||
      [...expectedKeys].some(key => !mappedKeys.has(key))) reasons.push('map_coverage_mismatch');
  for (const row of columns) {
    const table = expectedTables.get(row.source_table);
    const column = table?.columns.find(item => item.name === row.source_column);
    if (!column || row.target_table !== row.source_table || row.target_column !== row.source_column ||
        row.sqlite_type !== column.type || Number(row.not_null) !== column.notnull ||
        Number(row.pk) !== column.pk || !['P','D','H?'].includes(row.disposition)) {
      reasons.push('map_contract_mismatch');
    }
  }
  if (!reasons.length) {
    for (const row of columns) {
      const statement = db.prepare(`SELECT typeof(${identifier(row.source_column)}) AS storage FROM ${identifier(row.source_table)}`);
      const allowed = row.sqlite_type === 'INTEGER' ? 'integer' : 'text';
      for (const value of statement.all()) {
        if (value.storage !== allowed && !(value.storage === 'null' && row.not_null === '0' && row.pk === '0')) {
          reasons.push('storage_class_mismatch');
          break;
        }
      }
    }
  }
  // This is deliberately a fixture-only subset, not a V0 domain allowlist.
  // Other historical values need a reviewed per-value policy before a route
  // can classify them; matching the physical catalogue alone is insufficient.
  if (!reasons.length) {
    const sample = [
      ['meta', 'key', 'signing_key'],
      ['contacts', 'status', 'unsubscribed'],
      ['jobs', 'status', 'suppressed'],
      ['entities', 'kind', 'campaigns'],
      ['job_feedback', 'status', 'complained'],
      ['provider_events', 'type', 'Complaint'],
    ];
    for (const [table, column, expected] of sample) {
      const row = db.prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN ${identifier(column)} IS NOT ? THEN 1 ELSE 0 END) AS unmatched FROM ${identifier(table)}`).get(expected);
      if (row.total === 0 || row.unmatched !== 0) reasons.push('fixture_value_unmapped');
    }
  }
  // V0 declares no FKs for jobs.campaign/contact or jobs.tenant/email.
  // Check their fixture relationships separately; no row value is returned.
  if (!reasons.length) {
    const broken = db.prepare(`
      SELECT COUNT(*) AS total FROM jobs AS j
      LEFT JOIN contacts AS c ON c.id = j.contact
      LEFT JOIN entities AS e ON e.id = j.campaign
      WHERE c.id IS NULL OR e.id IS NULL
         OR j.tenant IS NOT c.tenant OR j.tenant IS NOT e.tenant
         OR j.email IS NOT c.email
    `).get().total;
    if (broken !== 0) reasons.push('logical_link_mismatch');
  }
  // V07 is limited to the exact synthetic sample. The V0 schema has no FK
  // between contacts and suppressions, and a consent bit is not a current
  // consent grant. Other historical shapes require a reviewed policy.
  if (!reasons.length) {
    const unclassifiedBit = db.prepare('SELECT COUNT(*) AS total FROM contacts WHERE consent NOT IN (0,1)').get().total;
    if (unclassifiedBit !== 0) reasons.push('fixture_consent_unmapped');
    const missingSuppression = db.prepare(`
      SELECT COUNT(*) AS total FROM contacts AS c
      LEFT JOIN suppressions AS s ON s.tenant = c.tenant AND s.email = c.email
      WHERE c.status = 'unsubscribed' AND s.tenant IS NULL
    `).get().total;
    const unmatchedSuppression = db.prepare(`
      SELECT COUNT(*) AS total FROM suppressions AS s
      LEFT JOIN contacts AS c ON c.tenant = s.tenant AND c.email = s.email
      WHERE c.id IS NULL
    `).get().total;
    if (missingSuppression !== 0 || unmatchedSuppression !== 0) reasons.push('fixture_suppression_relation_unmapped');
  }
  // Values in D/H? groups have no approved operational disposition. Even the
  // exact fixture is a historical candidate, never an eligible source.
  if (!reasons.length) reasons.push('operational_policy_pending');
  return Object.freeze({
    sourceClass: reasons.length === 1 && reasons[0] === 'operational_policy_pending'
      ? 'LEGACY_UNANCHORED' : 'UNKNOWN',
    reasons: [...new Set(reasons)], state:'UNKNOWN', migrationSourceEligible:false,
    activationPermitted:false, ack:false, send:false,
  });
}
