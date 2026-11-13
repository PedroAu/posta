// Local synthetic benchmark only. This neither changes a project database nor
// authorizes a schema migration or production operation.
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';

const db = new DatabaseSync(':memory:');
try {
  db.exec('CREATE TABLE suppressions(tenant TEXT NOT NULL,email TEXT NOT NULL,created TEXT NOT NULL,PRIMARY KEY(tenant,email)); BEGIN');
  const insert = db.prepare('INSERT INTO suppressions VALUES(?,?,?)');
  for (let i = 0; i < 15000; i++) insert.run('fixture', `blocked-${i}@example.invalid`, 'fixture');
  db.exec('COMMIT');
  const sql = 'SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE';
  const measure = missing => {
    const statement = db.prepare(sql), started = performance.now();
    let found = 0;
    for (let i = 0; i < 1000; i++) found += statement.get('fixture', `${missing ? 'ABSENT' : 'BLOCKED'}-${i}@EXAMPLE.INVALID`) ? 1 : 0;
    if (found !== (missing ? 0 : 1000)) throw new Error('Synthetic lookup returned inconsistent results');
    return { elapsedMs: Math.round(performance.now() - started), found, plan: db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('fixture', 'BLOCKED-0@EXAMPLE.INVALID').map(row => row.detail) };
  };
  const existing = { hits: measure(false), misses: measure(true) };
  db.exec('CREATE INDEX candidate_suppression_nocase ON suppressions(tenant,email COLLATE NOCASE)');
  const candidate = { hits: measure(false), misses: measure(true) };
  process.stdout.write(`${JSON.stringify({ node: process.version, suppressions: 15000, lookups: 1000, existing, candidate, network: false, fixture: true })}\n`);
} finally { db.close(); }
