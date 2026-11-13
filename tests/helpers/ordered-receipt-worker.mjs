// Separate-process test worker. Uses only a disposable SQLite fixture.
import { DatabaseSync } from 'node:sqlite';
import { appendCandidateReceiptOrder } from '../../server/intake/spool-sequence-candidate.mjs';

const [path,prefix]=process.argv.slice(2);
const db=new DatabaseSync(path);
db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
process.send?.({type:'ready'});
process.once('message',()=>{
  try {
    process.send?.({type:'attempting'});
    for(let n=0;n<8;n++) {
      const id=`${prefix}-${n}`;
      db.exec('BEGIN IMMEDIATE');
      db.prepare('INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,'i','t','g','unsubscribe','p',Buffer.from(id),Buffer.alloc(32),'key','epoch',Buffer.alloc(12),Buffer.from('fixture'),Buffer.alloc(16),'2026-01-01','pending');
      appendCandidateReceiptOrder(db,id);
      db.exec('COMMIT');
    }
    db.close(); process.send?.({type:'done'}); process.disconnect?.();
  } catch {
    try { if(db.isTransaction) db.exec('ROLLBACK'); db.close(); } catch {}
    process.send?.({type:'failed'}); process.exitCode=1; process.disconnect?.();
  }
});
