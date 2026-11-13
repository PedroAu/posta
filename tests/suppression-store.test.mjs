import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../server/db.mjs';

test('store suppression does not add case variants and remains tenant scoped', () => {
  const store = createStore(':memory:');
  const { db } = store;
  try {
    const tenant = db.prepare('INSERT INTO tenants VALUES(?,?,?,?)');
    tenant.run('a', 'A', 0, '{}');
    tenant.run('b', 'B', 0, '{}');
    store.addContact('a', { email: 'Person@example.invalid', name: '', tag: '', status: 'subscribed', consent: true, source: 'fixture' });
    store.suppress('a', 'Person@example.invalid');
    store.suppress('a', 'person@example.invalid');
    store.suppress('b', 'person@example.invalid');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE').get('a', 'PERSON@example.invalid').n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE').get('b', 'PERSON@example.invalid').n, 1);
    assert.equal(store.contacts('a')[0].status, 'unsubscribed');
  } finally { db.close(); }
});

test('a suppression failure rolls back all effects without rolling back an outer transaction', () => {
  for (const outer of [false, true]) {
    const store = createStore(':memory:');
    const { db } = store;
    try {
      db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('a', 'A', 0, '{}');
      store.addContact('a', { email: 'person@example.invalid', name: '', tag: '', status: 'subscribed', consent: true, source: 'fixture' });
      db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run('j','a','campaign','contact','person@example.invalid','queued','ses','','','','','token','fixture');
      db.exec("CREATE TRIGGER fixture_fail_jobs BEFORE UPDATE OF status ON jobs BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
      if (outer) { db.exec('BEGIN IMMEDIATE'); db.prepare('UPDATE tenants SET name=? WHERE id=?').run('outer change','a'); }
      assert.throws(() => store.suppress('a','person@example.invalid'), /fixture failure/);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM suppressions').get().n,0);
      assert.equal(db.prepare('SELECT status FROM contacts').get().status,'subscribed');
      assert.equal(db.prepare('SELECT status FROM jobs').get().status,'queued');
      assert.equal(db.isTransaction,outer);
      if (outer) {
        assert.equal(db.prepare("SELECT name FROM tenants WHERE id='a'").get().name,'outer change');
        db.exec('ROLLBACK');
      }
    } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
  }
});

test('failed contact insertion rolls back its suppression while preserving the outer transaction', () => {
  for (const outer of [false, true]) {
    const store = createStore(':memory:');
    const { db } = store;
    try {
      db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('a', 'A', 0, '{}');
      store.addContact('a', { email: 'person@example.invalid', name: '', tag: '', status: 'subscribed', consent: true, source: 'fixture' });
      db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run('j','a','campaign','contact','person@example.invalid','queued','ses','','','','','token','fixture');
      if (outer) { db.exec('BEGIN IMMEDIATE'); db.prepare('UPDATE tenants SET name=? WHERE id=?').run('outer change','a'); }
      assert.throws(() => store.addContact('a', { email: 'person@example.invalid', name: '', tag: '', status: 'unsubscribed', consent: true, source: 'fixture' }));
      assert.equal(db.prepare('SELECT COUNT(*) n FROM suppressions').get().n,0);
      assert.equal(db.prepare('SELECT status FROM contacts').get().status,'subscribed');
      assert.equal(db.prepare('SELECT status FROM jobs').get().status,'queued');
      assert.equal(db.isTransaction,outer);
      if (outer) {
        assert.equal(db.prepare("SELECT name FROM tenants WHERE id='a'").get().name,'outer change');
        db.exec('ROLLBACK');
      }
    } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
  }
});
