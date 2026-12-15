// Story 1.1.2. Compile data and checks for exactly one synthetic shape.
// No database pathname, target creation, credential issuance or authority.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { loadMigrations } from '../../server/migrations/runner.mjs';
import { inspectSyntheticV0, parseColumnMap, typedSyntheticBags } from './legacy-v0-synthetic-harness.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root));
const base = 'docs/qa/story-1-1-2-v0-fixture-plan-20261215.json';
const compiler = 'tests/helpers/legacy-v0-conversion-compiler.mjs';
const auditor = 'tests/helpers/legacy-v0-conversion-audit.mjs';
const dependencies = [
  base, compiler, auditor, 'scripts/backup-sqlite.py',
  'server/auth-session-schema.mjs', 'server/campaign-queue-controls-schema.mjs',
  'server/campaign-queue-counters.mjs', 'server/campaign-revision-compact-schema.mjs',
  'server/campaign-revision-identity-audit.mjs', 'server/campaign-revision-identity-schema-compiled.mjs',
  'server/campaign-revision-identity-schema.mjs', 'server/campaign-runtime-status-schema.mjs',
  'server/campaign-runtime-status.mjs', 'server/campaign-schedule-publication-schema.mjs',
  'server/campaign-schedule-staging-schema.mjs', 'server/campaign-schedule-validation-schema.mjs',
  'server/consent-ledger.mjs', 'server/maintenance.mjs', 'server/published-job-visibility.mjs',
];
const requireMatch = ok => { if (!ok) throw new Error('synthetic_plan_refused'); };

// Every non-P field has an explicit rule. No fallback copy for new fields.
const decisions = {
  'tenants.demo': 'retain', 'tenants.settings': 'retain',
  'entities.kind': 'retain', 'entities.data': 'retain',
  'contacts.status': 'retain', 'contacts.consent': 'retain',
  'jobs.status': 'retain', 'jobs.mode': 'retain', 'jobs.html': 'retain',
  'jobs.provider_id': 'retain', 'jobs.error': 'retain', 'jobs.token': 'freshSuppressedLocalToken',
  'job_feedback.status': 'retain',
  'provider_events.id': 'retain', 'provider_events.provider_id': 'retain',
  'provider_events.type': 'retain', 'provider_events.created': 'retain',
  'meta.key': 'fixedSigningKeyName', 'meta.value': 'freshSigningKey',
  'users.password': 'rotatedPasswordHash',
  'sessions.token': 'exclude', 'sessions.user': 'exclude', 'sessions.expires': 'exclude',
};

function transform(map) {
  const byTable = {};
  for (const row of map) {
    const field = row.source_table + '.' + row.source_column;
    const action = decisions[field] ?? 'retain';
    const group = action === 'exclude' ? 'H?' : Object.hasOwn(decisions, field) ? 'D' : 'P';
    requireMatch(row.disposition === group);
    const table = byTable[row.source_table] ??= {};
    table[row.source_column] = [group, action];
  }
  requireMatch(Object.keys(decisions).length === 23 && map.length === 53);
  return byTable;
}

function tables(inventory, target = false) {
  return Object.fromEntries(inventory.tables.map(table => [table.name, {
    columns: table.columns.map(column => column.name),
    rows: target && table.name === 'sessions' ? 0 : table.rowCount,
  }]));
}

function sourceProjection(inventory, map, fixture) {
  const reference = new DatabaseSync(':memory:');
  try {
    reference.exec(fixture);
    reference.prepare('UPDATE sessions SET token=?,expires=?').run(
      'active-synthetic-session', Date.parse('2026-12-16T12:00:00Z'));
    reference.prepare('UPDATE meta SET value=?').run('ab'.repeat(32));
    requireMatch(inspectSyntheticV0(reference, inventory, map).sourceClass === 'LEGACY_UNANCHORED');
    // Only the old password salt varies. The auditor authenticates it separately.
    const fixed = map.filter(row => row.source_table !== 'users' || row.source_column !== 'password');
    return typedSyntheticBags(reference, fixed);
  } finally { reference.close(); }
}

export async function compileSyntheticConversion() {
  const previous = read(base);
  requireMatch(sha(previous) === '8432270099478691c666937c85f15ed33237d99180d5dc56a030edfac2718181');
  const prior = JSON.parse(previous);
  const artifacts = { ...prior.artifacts, ...prior.migrationSources };
  for (const [path, digest] of Object.entries(artifacts)) requireMatch(sha(read(path)) === digest);
  for (const path of dependencies) artifacts[path] = sha(read(path));

  const inventory = JSON.parse(read('docs/qa/story-1-1-2-v0-0018-inventory-20261204.json'));
  const map = parseColumnMap(read('docs/qa/story-1-1-2-v0-column-map-candidate-20261204.csv').toString());
  const fixture = read('tests/fixtures/legacy-v0.sql').toString();
  requireMatch(inventory.sourceCatalogSha256 === prior.sourceCatalogue &&
    inventory.destinationCataloguePin === prior.destinationCatalogue);
  const files = readdirSync(new URL('server/migrations/', root))
    .filter(file => /^\d{4}-[a-z0-9-]+\.mjs$/.test(file)).sort().map(file => 'server/migrations/' + file);
  requireMatch(files.length === 18 && JSON.stringify(files) === JSON.stringify(Object.keys(prior.migrationSources)));
  const migrations = await loadMigrations();
  const appliedAt = '2026-12-04T00:00:00.000Z';
  const ledger = migrations.map(({ id, name, checksum, reversible, description }, i) => {
    requireMatch(id === inventory.applied[i] && checksum === artifacts[files[i]]);
    return [id, name, checksum, appliedAt, Number(reversible), description];
  });

  return {
    version: 'POSTA_V0_TO_0018_SYNTHETIC_CONVERSION_V1', scope: 'credential-fixture-only',
    conversionCompiler: compiler, auditor, artifacts,
    source: {
      sourceClass: 'LEGACY_UNANCHORED', catalogue: prior.sourceCatalogue,
      tables: tables(inventory.source),
      fixedExceptPassword: sourceProjection(inventory, map, fixture),
      password: 'synthetic-scrypt-authenticated-16-byte-salt',
    },
    transformation: transform(map),
    insertionOrder: ['tenants', 'users', 'contacts', 'suppressions', 'entities', 'jobs',
      'job_feedback', 'provider_events', 'meta'],
    destination: {
      catalogue: prior.destinationCatalogue, rawObjects: sha(JSON.stringify(inventory.destination.objects)),
      tables: tables(inventory.destination, true),
      migrations: files, appliedAt,
      derived: {
        schema_migrations: ledger,
        campaign_queue_campaign_counts: [['tenant-fixture', 'campaign-fixture', 'local', 1, 0, 0, 0]],
        campaign_queue_control_state: [['tenant-fixture', 'campaign-fixture', 0, 'paused']],
        campaign_queue_quota: [['global', 0]],
      },
    },
    conversionPlanSealed: true, materializer: null, selection: false, state: 'UNKNOWN',
    activationPermitted: false, migrationSourceEligible: false, ack: false, send: false,
  };
}
