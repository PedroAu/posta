export const FRESHNESS_JOURNAL_SCHEMA = Object.freeze({
  head: "CREATE TABLE posta_freshness_head (singleton INTEGER PRIMARY KEY CHECK(singleton=1), position TEXT NOT NULL, version TEXT NOT NULL, commitment TEXT NOT NULL, snapshot TEXT NOT NULL)",
  log: "CREATE TABLE posta_freshness_log (position TEXT PRIMARY KEY, version TEXT NOT NULL, operation_id TEXT NOT NULL UNIQUE, operation_type TEXT NOT NULL, prior_commitment TEXT NOT NULL, snapshot TEXT NOT NULL, commitment TEXT NOT NULL)",
});
