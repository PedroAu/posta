export function seedMigrationLedger(db,migrations){
  db.exec(`
CREATE TABLE schema_migrations(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  reversible INTEGER NOT NULL CHECK(reversible IN (0,1)),
  description TEXT NOT NULL
);`);
  const insert=db.prepare('INSERT INTO schema_migrations VALUES(?,?,?,?,?,?)');
  for(const migration of migrations)insert.run(migration.id,migration.name,migration.checksum,'2026-12-10T12:00:00.000Z',migration.reversible?1:0,migration.description);
}
