// Two occurrences per disposable installation in this drill. The parent holds the terminal
// pin independently. The fixture seed below is NOT a production secret.
import {registerNoticeAndOccurrence} from './ingress-consent-supervisor.mjs';
import {createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {lstatSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createNonceAllocator,frame,openEnvelope,sealEnvelope} from '../../server/intake/envelope.mjs';
import {runIntakeTransaction} from '../../server/intake/transaction-runner.mjs';
import {matchUnsubscribeEvidence,unsubscribeEvidencePair} from '../../server/intake/experimental-unsubscribe-evidence.mjs';

const prepared = new WeakMap();
const scope = {installationId:'i',tenantId:'t'};
const fail = () => { throw new Error('503 evidence unavailable'); };
const requireState = ok => { if (!ok) fail(); };
const hex = b => Buffer.from(b).toString('hex');
const isDigest = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const commit = (db,fn) => runIntakeTransaction(db,undefined,fn);
function key(root,purpose) {
  return createHmac('sha256',Buffer.alloc(32,91)).update(frame(['fixture-only/v1',root.generation,purpose])).digest();
}
function mac(root,purpose,fields) {
  return createHmac('sha256',key(root,purpose)).update(frame(['posta/503-test/v1',root.file,root.generation,...fields])).digest('hex');
}
function withLedger(root,pending,run,readOnly=false) {
  let db;
  try {
    requireState(process.env.NODE_ENV === 'test' && !process.env.AWS_LAMBDA_FUNCTION_NAME &&
      realpathSync(root.dir) === root.dir && /^[-a-f0-9]{36}$/.test(root.generation));
    const path = join(root.dir,'notice.sqlite');
    function checkFile() {
      const file = lstatSync(path,{bigint:true});
      requireState(file.isFile() && file.nlink === 1n && file.dev+':'+file.ino === root.file &&
        !lstatSync(join(root.dir,'unavailable'),{throwIfNoEntry:false}));
    }
    function check() {
      checkFile();
      const rows = db.prepare('SELECT generation,pending FROM veto LIMIT 2').all();
      requireState(rows.length === 1 && rows[0].generation === root.generation && rows[0].pending === pending);
    }
    checkFile();
    db = new DatabaseSync(path,{readOnly});
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; PRAGMA synchronous=FULL');
    if (readOnly) db.exec('PRAGMA query_only=ON; BEGIN');
    check();
    const result = run(db);
    check();
    return result;
  } catch { fail(); }
  finally { db?.close(); }
}
function pair(root,token) {
  return unsubscribeEvidencePair({...scope,token,lookupKey:key(root,'lookup'),proofKey:key(root,'proof')});
}
function meta(root,kind,intentId) {
  return {...scope,generationId:root.generation,kind,intentId,keyId:'lab-'+kind,policyVersion:'503-v1'};
}
function nonceConfig(root,purpose) {
  return {installationId:scope.installationId,purpose,epochId:root.generation};
}
function encrypt(root,db,kind,id,plaintext) {
  try {
    const nonce = createNonceAllocator(db,undefined,'managed').reserve(nonceConfig(root,kind));
    return {nonce,...sealEnvelope({meta:meta(root,kind,id),key:key(root,kind+":"+id),nonce,plaintext})};
  } finally { plaintext.fill(0); }
}
function decrypt(root,kind,intentId,row) {
  return openEnvelope({meta:meta(root,kind,intentId),key:key(root,kind+":"+intentId),
    nonce:row.nonce,ciphertext:row.ciphertext,tag:row.tag});
}
const sealed = row => [hex(row.nonce),hex(row.ciphertext),hex(row.tag)];
function frozen(db,root) {
  const rows = db.prepare('SELECT * FROM evidence_index LIMIT 2').all();
  requireState(rows.length === 1);
  const row = rows[0];
  return {row,digest:mac(root,'index-pin',[row.id,...sealed(row)])};
}
// Rebuild the complete ordered chain even when only one receipt is requested.
// A pending final notice is legal only inside its own capture operation.
function history(db,root,digest,pending=false) {
  const notices = db.prepare('SELECT * FROM evidence_notice ORDER BY seq LIMIT 3').all();
  const rows = db.prepare('SELECT * FROM evidence_capture ORDER BY seq LIMIT 3').all();
  requireState(notices.length <= 2 && notices.length === rows.length+Number(pending));
  let terminal = digest;
  for (let i = 0; i < notices.length; i++) {
    const {seq,id,signature} = notices[i];
    requireState(seq === i+1 && signature === mac(root,'notice',[String(seq),id,digest,terminal]));
    if (i === rows.length) return {notice:signature,terminal,rows};
    const record = rows[i];
    requireState(record.seq === seq);
    record.id = binding(root,signature,record.mode);
    terminal = mac(root,'terminal',[record.id,...sealed(record)]);
  }
  return {terminal,rows};
}

export function prepareEvidence(root,token,{deliveryId,reference}) {
  withLedger(root,0,db => {
    const ref = JSON.parse(reference);
    requireState(isDigest(deliveryId) && ref.version === 2 && ref.installationId === scope.installationId &&
      ref.tenantId === scope.tenantId && Buffer.isBuffer(reference) && reference.length <= 16384);
    db.exec(`CREATE TABLE evidence_index(id TEXT PRIMARY KEY,nonce BLOB NOT NULL,ciphertext BLOB NOT NULL,tag BLOB NOT NULL) STRICT;
      CREATE TABLE evidence_notice(seq INTEGER PRIMARY KEY CHECK(seq IN (1,2)),id TEXT NOT NULL UNIQUE,signature TEXT NOT NULL) STRICT;
      CREATE TABLE evidence_capture(seq INTEGER PRIMARY KEY CHECK(seq IN (1,2)),mode TEXT NOT NULL,
        nonce BLOB NOT NULL,ciphertext BLOB NOT NULL,tag BLOB NOT NULL) STRICT`);
    const allocator = createNonceAllocator(db);
    for (const purpose of ['index','capture']) allocator.initialize({...nonceConfig(root,purpose),prefix:randomBytes(4)});
    const id = randomUUID();
    const data = Buffer.concat([pair(root,token),Buffer.from(deliveryId,'hex'),reference]);
    const entry = encrypt(root,db,'index',id,data);
    commit(db,() => requireState(db.prepare('INSERT INTO evidence_index VALUES(?,?,?,?)')
      .run(id,entry.nonce,entry.ciphertext,entry.tag).changes === 1));
    prepared.set(root,{digest:frozen(db,root).digest,count:0});
  });
}
export function reserveEvidenceNotice(root,previousPin) {
  const state = prepared.get(root);
  requireState(state && !state.notice && state.count < 2 && state.pin === previousPin);
  let committed;
  registerNoticeAndOccurrence(root,db => {
    requireState(frozen(db,root).digest === state.digest);
    const {terminal,rows} = history(db,root,state.digest);
    requireState(rows.length === state.count && terminal === (previousPin ?? state.digest));
    const seq = state.count+1, id = randomUUID();
    const signature = mac(root,'notice',[String(seq),id,state.digest,terminal]);
    requireState(db.prepare('INSERT INTO evidence_notice VALUES(?,?,?)').run(seq,id,signature).changes === 1);
    requireState(history(db,root,state.digest,true).notice === signature);
    committed = signature;
    return true;
  });
  state.notice = committed;
}
function binding(root,notice,mode) {
  requireState(['manual','one-click'].includes(mode));
  return mac(root,'binding',[notice,mode]);
}
export function captureEvidence(root,token,mode) {
  const state = prepared.get(root);
  requireState(state?.notice);
  prepared.delete(root);
  const pin = withLedger(root,1,db => {
    const id = binding(root,state.notice,mode);
    const entry = encrypt(root,db,'capture',id,pair(root,token));
    return commit(db,() => {
      const current = frozen(db,root);
      const historyBefore = history(db,root,current.digest,true);
      requireState(current.digest === state.digest && historyBefore.notice === state.notice &&
        historyBefore.rows.length === state.count && historyBefore.terminal === (state.pin ?? state.digest));
      requireState(db.prepare('INSERT INTO evidence_capture VALUES(?,?,?,?,?)')
        .run(state.count+1,mode,entry.nonce,entry.ciphertext,entry.tag).changes === 1);
      const terminal = mac(root,'terminal',[id,...sealed(entry)]);
      requireState(history(db,root,current.digest).terminal === terminal);
      return terminal;
    });
  });
  prepared.set(root,{digest:state.digest,count:state.count+1,pin});
  return pin;
}
export function recoverEvidence(root,expected,sequence=1,expectedMode) {
  requireState(isDigest(expected) && Number.isSafeInteger(sequence) && sequence >= 1);
  return withLedger(root,1,db => {
    const {row,digest} = frozen(db,root);
    const {terminal,rows} = history(db,root,digest);
    requireState(sequence <= rows.length && timingSafeEqual(Buffer.from(terminal,'hex'),Buffer.from(expected,'hex')));
    let saved, requested;
    try {
      saved = decrypt(root,'index',row.id,row);
      const capture = rows[sequence-1];
      requested = decrypt(root,'capture',capture.id,capture);
      requireState(expectedMode === undefined || capture.mode === expectedMode);
      return matchUnsubscribeEvidence(requested,[{pair:saved.subarray(0,64),
        deliveryId:hex(saved.subarray(64,96)),reference:saved.subarray(96)}]);
    } finally { saved?.fill(0); requested?.fill(0); }
  },true);
}
