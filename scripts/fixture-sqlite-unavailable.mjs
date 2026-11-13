// Only for the disposable DynamoDB fixture bundle, which never opens SQLite.
// Any accidental use must fail rather than silently simulate database work.
export class DatabaseSync {
  constructor() { throw new Error('SQLite is unavailable in this fixture'); }
}
