// Storage engine for the independent witness. This has no network listener,
// deployment credentials or material attestation factory. The fixed runtime
// must authenticate its database/configuration and fetch the index itself.
import { createHash, createPublicKey, KeyObject, sign } from 'node:crypto';
import { types } from 'node:util';
import { capturePlainData } from '../plain-data.mjs';
import { captureFreshnessTableAnchor } from './freshness-table-anchor.mjs';
import { inspectOperationalSpoolKeyIndex } from './operational-spool-key-index-audit.mjs';
import { captureOperationalSpoolKeyWitnessRequest, operationalSpoolKeyWitnessSigningBytes, canonicalOperationalSpoolKeyWitnessBytes, operationalSpoolKeyWitnessPinsBytes } from './operational-spool-key-witness.mjs';

const unavailable = () => new Error('spool key witness storage unavailable');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const identity = ['authorityDomainId','objectId','witnessId','observerKeyId'];
const durableAdapters = new WeakMap();
const transactionDepth = new WeakMap();
function transaction(db, work) {
  if (transactionDepth.get(db)) return work();
  const durable=durableAdapters.get(db);
  transactionDepth.set(db,true);
  try {
    if(durable) return durable.transactionSync(work);
    db.exec('BEGIN IMMEDIATE');
    try {const value=work();db.exec('COMMIT');return value;}catch(error){db.exec('ROLLBACK');throw error;}
  } finally {transactionDepth.delete(db);}
}
const schema = [
  'CREATE TABLE spool_key_witness_commands(operation_id TEXT PRIMARY KEY, nonce TEXT NOT NULL UNIQUE, command_digest TEXT NOT NULL, head_version TEXT NOT NULL, head_digest TEXT NOT NULL) STRICT',
  'CREATE TABLE spool_key_witness_configuration(singleton INTEGER PRIMARY KEY CHECK(singleton=1), bytes TEXT NOT NULL) STRICT',
  'CREATE TABLE spool_key_witness_head(singleton INTEGER PRIMARY KEY CHECK(singleton=1), version TEXT NOT NULL, digest TEXT NOT NULL) STRICT',
  'CREATE TABLE spool_key_witness_history(version TEXT PRIMARY KEY, digest TEXT NOT NULL, previous_version TEXT, previous_digest TEXT) STRICT',
];
function exact(value, fields) {
  const captured = capturePlainData(value, fields);
  if (Object.keys(captured).length !== fields.length || fields.some(field => !Object.hasOwn(captured, field))) throw unavailable();
  return captured;
}
function head(value) {
  const captured = exact(value, ['version','digest']);
  if (typeof captured.version !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(captured.version) || BigInt(captured.version) > (1n << 64n)-1n ||
      typeof captured.digest !== 'string' || !/^[a-f0-9]{64}$/.test(captured.digest)) throw unavailable();
  return Object.freeze(captured);
}
function configuration(raw, administrativePublicKey, signingKey) {
  const value = exact(raw, ['protocol',...identity,'signingKeySha256','root','table','initialGlobalHead']);
  if (value.protocol !== 'POSTA_SPOOL_KEY_WITNESS_STATE_V1') throw unavailable();
  for (const field of identity) if (typeof value[field] !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(value[field])) throw unavailable();
  if (!(administrativePublicKey instanceof KeyObject) || administrativePublicKey.type !== 'public' || administrativePublicKey.asymmetricKeyType !== 'ed25519' ||
      !(signingKey instanceof KeyObject) || signingKey.type !== 'private' || signingKey.asymmetricKeyType !== 'ed25519') throw unavailable();
  const root = exact(value.root, ['protocol','authorityDomainId','signerSha256','witnessPinsSha256','phase']);
  // Signing key identity is checked against the persisted public-key digest
  // through createPublicKey by the caller below, never observerKeyId.
  if (root.protocol !== 'POSTA_SPOOL_KEY_ROOT_V1' || root.phase !== 'ACTIVE' || root.authorityDomainId !== value.authorityDomainId ||
      root.signerSha256 !== sha(administrativePublicKey.export({ type:'spki',format:'der' })) ||
      !/^[a-f0-9]{64}$/.test(root.witnessPinsSha256) || !/^[a-f0-9]{64}$/.test(value.signingKeySha256)) throw unavailable();
  const initial = head(value.initialGlobalHead);
  if (initial.version !== '0') throw unavailable();
  const pins=Object.fromEntries([...identity,'signingKeySha256'].map(field=>[field,value[field]]));
  if (sha(operationalSpoolKeyWitnessPinsBytes(pins)) !== root.witnessPinsSha256) throw unavailable();
  return Object.freeze({ ...value, root: Object.freeze(root), table: captureFreshnessTableAnchor(value.table), initialGlobalHead: initial });
}
function captureConfiguration(raw, admin, signer) {
  const captured = configuration(raw, admin, signer);
  if (sha(createPublicKey(signer).export({ type:'spki',format:'der' })) !== captured.signingKeySha256) throw unavailable();
  return captured;
}
function verifySchema(db) {
  const rows = db.prepare("SELECT name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
  if (JSON.stringify(rows.map(row=>row.sql)) !== JSON.stringify([...schema].sort())) throw unavailable();
  if (!durableAdapters.has(db) && db.prepare('PRAGMA synchronous').get().synchronous !== 2) throw unavailable();
}
function readState(db, bytes) {
  verifySchema(db);
  const config = db.prepare('SELECT bytes FROM spool_key_witness_configuration WHERE singleton=1').get();
  if (config?.bytes !== bytes) throw unavailable();
  const current = head(db.prepare('SELECT version,digest FROM spool_key_witness_head WHERE singleton=1').get());
  const row = db.prepare('SELECT digest FROM spool_key_witness_history WHERE version=?').get(current.version);
  if (row?.digest !== current.digest) throw unavailable();
  const history = db.prepare('SELECT version,digest,previous_version,previous_digest FROM spool_key_witness_history').all();
  history.sort((a,b)=>BigInt(a.version)<BigInt(b.version)?-1:BigInt(a.version)>BigInt(b.version)?1:0);
  let prior;
  for (const value of history) {
    head({version:value.version,digest:value.digest});
    if (!prior ? value.version !== '0' || value.digest !== JSON.parse(bytes).initialGlobalHead.digest || value.previous_version !== null || value.previous_digest !== null :
      BigInt(value.version) <= BigInt(prior.version) || value.previous_version !== prior.version || value.previous_digest !== prior.digest) throw unavailable();
    prior=value;
  }
  if (!prior || prior.version !== current.version || prior.digest !== current.digest) throw unavailable();
  return current;
}
function captureRows(input) {
  if (!Array.isArray(input) || types.isProxy(input)) throw unavailable();
  const fields=Object.getOwnPropertyDescriptors(input), size=fields.length?.value;
  if (!Number.isSafeInteger(size) || size<0 || size>32768 || Reflect.ownKeys(fields).length!==size+1) throw unavailable();
  return Array.from({length:size},(_,i)=>{
    const field=fields[String(i)];
    if (!field || !Object.hasOwn(field,'value')) throw unavailable();
    const value=capturePlainData(field.value);
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([name,raw])=>{
      const attribute=capturePlainData(raw,['S','N']);
      if(Object.keys(attribute).length!==1 || typeof Object.values(attribute)[0]!=='string') throw unavailable();
      return [name,attribute];
    })));
  });
}
export function provisionSpoolKeyWitnessStore(db, raw, admin, signer) {
  const config = captureConfiguration(raw, admin, signer);
  if (!durableAdapters.has(db)) db.exec('PRAGMA synchronous=FULL');
  transaction(db,()=>{
    if (db.prepare("SELECT name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().length !== 0) throw unavailable();
    for (const statement of schema) db.exec(statement);
    db.prepare('INSERT INTO spool_key_witness_configuration VALUES(1,?)').run(JSON.stringify(config));
    db.prepare('INSERT INTO spool_key_witness_head VALUES(1,?,?)').run(config.initialGlobalHead.version, config.initialGlobalHead.digest);
    db.prepare('INSERT INTO spool_key_witness_history VALUES(?,?,NULL,NULL)').run(config.initialGlobalHead.version, config.initialGlobalHead.digest);
    readState(db, JSON.stringify(config));
  });
  return Object.freeze({ provisioned:true, authorityCurrent:false, materialUnique:false, admission:false, ack:false, send:false });
}
export function openSpoolKeyWitnessStore(db, raw, admin, signer) {
  const config = captureConfiguration(raw, admin, signer), bytes = JSON.stringify(config);
  readState(db, bytes);
  let closed = false;
  const check=()=>{if(closed)throw unavailable();};
  const advance=snapshot=>{
    check();
    const captured=exact(snapshot,['currentGlobalHead','items']),currentGlobalHead=head(captured.currentGlobalHead),rows=captureRows(captured.items);
    return transaction(db,()=>{
      const current=readState(db,bytes);
      if(BigInt(currentGlobalHead.version)<BigInt(current.version)||(currentGlobalHead.version===current.version&&currentGlobalHead.digest!==current.digest))throw unavailable();
      const audited=inspectOperationalSpoolKeyIndex({table:config.table,root:config.root,administrativePublicKey:admin,initialGlobalHead:config.initialGlobalHead,currentGlobalHead,items:rows});
      if(!audited.indexMatchesHistory)throw unavailable();
      if(current.version!=='0'&&!rows.some(row=>row.pk?.S==='SPOOLKEYGLOBAL#'+config.authorityDomainId&&row.sk?.S?.startsWith('OP#')&&row.global_version?.N===current.version&&row.global_digest?.S===current.digest))throw unavailable();
      if(current.version!==currentGlobalHead.version){
        db.prepare('INSERT INTO spool_key_witness_history VALUES(?,?,?,?)').run(currentGlobalHead.version,currentGlobalHead.digest,current.version,current.digest);
        const changed=db.prepare('UPDATE spool_key_witness_head SET version=?,digest=? WHERE singleton=1 AND version=? AND digest=?').run(currentGlobalHead.version,currentGlobalHead.digest,current.version,current.digest);
        if(changed.changes!==1)throw unavailable();
      }
      return readState(db,bytes);
    });
  };
  const readObservation=requestValue=>{
    check();
    const request=captureOperationalSpoolKeyWitnessRequest(requestValue);
    if(identity.some(field=>request[field]!==config[field]))throw unavailable();
    const observed=readState(db,bytes),now=Date.now();
    const observation={...request,head:observed,issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+5000).toISOString()};
    return canonicalOperationalSpoolKeyWitnessBytes({observation,signature:sign(null,operationalSpoolKeyWitnessSigningBytes(observation),signer).toString('base64url')});
  };
  return Object.freeze({
    close(){closed=true;},
    readObservation,
    currentHead(){check();return readState(db,bytes);},
    observe(request,snapshot){
      // Kept for the isolated local reference composition; the HTTP observer
      // calls readObservation only and has no snapshot or transition input.
      const captured=captureOperationalSpoolKeyWitnessRequest(request);
      if(identity.some(field=>captured[field]!==config[field]))throw unavailable();
      advance(snapshot);return readObservation(captured);
    },
    applyCommand(metadata,snapshot){
      check();
      const value=exact(metadata,['operationId','nonce','commandDigest','expectedHead']);
      if(typeof value.operationId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.operationId)||
        !['nonce','commandDigest'].every(field=>typeof value[field]==='string'&&/^[a-f0-9]{64}$/.test(value[field])))throw unavailable();
      const expected=head(value.expectedHead);
      return transaction(db,()=>{
        readState(db,bytes);
        const previous=db.prepare('SELECT nonce,command_digest,head_version,head_digest FROM spool_key_witness_commands WHERE operation_id=?').get(value.operationId);
        if(previous){
          if(previous.nonce!==value.nonce||previous.command_digest!==value.commandDigest)throw unavailable();
          return Object.freeze({operationId:value.operationId,commandDigest:value.commandDigest,head:{version:previous.head_version,digest:previous.head_digest},repeated:true});
        }
        const current=readState(db,bytes);
        if(current.version!==expected.version||current.digest!==expected.digest)throw unavailable();
        const next=advance(snapshot);
        db.prepare('INSERT INTO spool_key_witness_commands VALUES(?,?,?,?,?)').run(value.operationId,value.nonce,value.commandDigest,next.version,next.digest);
        return Object.freeze({operationId:value.operationId,commandDigest:value.commandDigest,head:next,repeated:false});
      });
    },
  });
}

// Explicit adapter for the real SQLite-backed Durable Object API. Unlike the
// Node reference this uses transactionSync/output durability, never emulates
// it with SQL BEGIN/COMMIT or pretends that a local PRAGMA controls Cloudflare.
export function createSpoolKeyWitnessDurableStorage(storage,raw,admin,signer){
  if(!storage||typeof storage.transactionSync!=='function'||typeof storage.sql?.exec!=='function'||typeof storage.sync!=='function')throw unavailable();
  const db={exec(query){storage.sql.exec(query);},prepare(query){return {
    all(...bindings){return storage.sql.exec(query,...bindings).toArray();},
    get(...bindings){return storage.sql.exec(query,...bindings).toArray()[0];},
    run(...bindings){const cursor=storage.sql.exec(query,...bindings);return {changes:cursor.rowsWritten};},
  };}};
  durableAdapters.set(db,storage);
  const config=captureConfiguration(raw,admin,signer);
  return Object.freeze({
    async observe(request){const value=openSpoolKeyWitnessStore(db,config,admin,signer).readObservation(request);await storage.sync();return value;},
    async command(action,metadata,snapshot){
      if(!['provision','advance'].includes(action))throw unavailable();
      const result=transaction(db,()=>{
        if(action==='provision'){
          const count=db.prepare("SELECT name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().length;
          if(count===0)provisionSpoolKeyWitnessStore(db,config,admin,signer);
          else{
            // Only the same already-committed genesis command is retryable.
            readState(db,JSON.stringify(config));
            if(!db.prepare('SELECT operation_id FROM spool_key_witness_commands WHERE operation_id=?').get(metadata.operationId))throw unavailable();
          }
        }
        return openSpoolKeyWitnessStore(db,config,admin,signer).applyCommand(metadata,snapshot);
      });
      await storage.sync();return result;
    },
  });
}
