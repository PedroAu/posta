// Called only inside the replay transaction. SQLite's legacy primary key is
// case-sensitive, so INSERT OR IGNORE alone can create case-variant rows.
export function ensureReplaySuppression(db, tenant, email, created) {
  if (!db || db.isTransaction !== true) throw new Error('suppression transaction unavailable');
  const rows = db.prepare('SELECT email FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE LIMIT 2').all(tenant, email);
  if (rows.length > 1) throw new Error('ambiguous suppression');
  if (rows.length === 1) return false;
  const result = db.prepare('INSERT OR IGNORE INTO suppressions(tenant,email,created) VALUES(?,?,?)').run(tenant, email, created);
  if (result.changes !== 1) throw new Error('suppression unavailable');
  return true;
}
