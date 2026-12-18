import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmodSync,chownSync,linkSync,mkdirSync,mkdtempSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {OWNER_SESSION_ISSUE_CREDENTIAL as ISSUE,OWNER_SESSION_LOOKUP_CREDENTIAL as LOOKUP,
  readOwnerSessionCredentials,__testOnlyReadKeyFilesWithoutDigest} from '../server/intake/owner-session-credentials.mjs';

const uid = process.getuid();
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const issue = Buffer.alloc(32,1), lookup = Buffer.alloc(32,2);
const anchor = Buffer.from(JSON.stringify({issueKeySha256:sha(issue),lookupKeySha256:sha(lookup)}));
const GENERIC = {message:'Credenciais de sessão indisponíveis.'};

function fixture(mutate) {
  const root = mkdtempSync(join(tmpdir(),'owner-cred-'));
  const directory = join(root,'creds');
  mkdirSync(directory,{mode:0o700});
  for (const [name,bytes] of [[ISSUE,issue],[LOOKUP,lookup]]) writeFileSync(join(directory,name),bytes,{mode:0o400});
  mutate?.(directory,root);
  return {root,directory,done:() => { chmodSync(directory,0o700); rmSync(root,{recursive:true,force:true}); }};
}
function refused(mutate,options = {}) {
  const f = fixture(mutate);
  try {
    assert.throws(() => readOwnerSessionCredentials({directory:f.directory,expectedUid:uid,anchorBytes:anchor,...options}),error => {
      assert.deepEqual({message:error.message},GENERIC);
      assert.ok(!error.message.includes(f.root) && error.cause === undefined);
      return true;
    });
  } finally { f.done(); }
}
const replace = (name,bytes,mode = 0o400) => directory => {
  rmSync(join(directory,name)); writeFileSync(join(directory,name),bytes); chmodSync(join(directory,name),mode);
};

test('owner session credentials: valid read returns both keys',() => {
  const f = fixture();
  try {
    const keys = readOwnerSessionCredentials({directory:f.directory,expectedUid:uid,anchorBytes:anchor});
    assert.ok(keys.issueKey.equals(issue) && keys.lookupKey.equals(lookup));
    keys.issueKey.fill(0); keys.lookupKey.fill(0);
  } finally { f.done(); }
});
test('owner session credentials: directory writable by group or other is refused',() => {
  for (const mode of [0o770,0o707,0o720]) refused(directory => chmodSync(directory,mode));
});
test('owner session credentials: directory owned by an unexpected uid is refused',{skip:uid !== 0 && 'needs root to chown'},() => {
  const f = fixture(directory => chownSync(directory,2000,2000));
  try {
    assert.throws(() => readOwnerSessionCredentials({directory:f.directory,expectedUid:1001,anchorBytes:anchor}),GENERIC);
  } finally { f.done(); }
});
test('owner session credentials: root-owned directory is accepted for a service uid',{skip:uid !== 0 && 'needs root to chown'},() => {
  const f = fixture((directory) => { chownSync(directory,0,0); for (const n of [ISSUE,LOOKUP]) chownSync(join(directory,n),1001,1001); });
  try {
    const keys = readOwnerSessionCredentials({directory:f.directory,expectedUid:1001,anchorBytes:anchor});
    keys.issueKey.fill(0); keys.lookupKey.fill(0);
  } finally { f.done(); }
});
test('owner session credentials: file owned by another uid is refused',{skip:uid !== 0 && 'needs root to chown'},() => {
  refused((directory) => chownSync(join(directory,LOOKUP),2000,2000),{expectedUid:0});
});
test('owner session credentials: directory symlink and non-directory are refused',() => {
  const f = fixture((directory,root) => symlinkSync(directory,join(root,'link')));
  try {
    assert.throws(() => readOwnerSessionCredentials({directory:join(f.root,'link'),expectedUid:uid,anchorBytes:anchor}),GENERIC);
    assert.throws(() => readOwnerSessionCredentials({directory:join(f.directory,ISSUE),expectedUid:uid,anchorBytes:anchor}),GENERIC);
  } finally { f.done(); }
});
test('owner session credentials: symlink, non-regular and missing files are refused',() => {
  refused((directory,root) => { writeFileSync(join(root,'real'),issue,{mode:0o400}); rmSync(join(directory,ISSUE)); symlinkSync(join(root,'real'),join(directory,ISSUE)); });
  refused(directory => { rmSync(join(directory,LOOKUP)); mkdirSync(join(directory,LOOKUP),{mode:0o400}); });
  refused(directory => rmSync(join(directory,ISSUE)));
  refused(directory => rmSync(join(directory,LOOKUP)));
});
test('owner session credentials: wrong file owner is refused',() => {
  const f = fixture();
  try {
    assert.throws(() => readOwnerSessionCredentials({directory:f.directory,expectedUid:uid + 1,anchorBytes:anchor}),GENERIC);
  } finally { f.done(); }
});
test('owner session credentials: mode other than 0400 is refused',() => {
  for (const mode of [0o440,0o644,0o600,0o404]) refused(replace(ISSUE,issue,mode));
});
test('owner session credentials: more than one link is refused',() => {
  refused((directory,root) => linkSync(join(directory,LOOKUP),join(root,'extra')));
});
test('owner session credentials: size 31 or 33 is refused',() => {
  for (const size of [31,33,0]) refused(replace(LOOKUP,Buffer.alloc(size,2)));
});
test('owner session credentials: equal keys and digest mismatch are refused',() => {
  refused(replace(LOOKUP,issue));
  refused(replace(LOOKUP,Buffer.alloc(32,2)),{anchorBytes:Buffer.from(JSON.stringify({issueKeySha256:sha(issue),lookupKeySha256:sha(Buffer.alloc(32,9))}))});
  refused(null,{anchorBytes:Buffer.from(JSON.stringify({issueKeySha256:sha(lookup),lookupKeySha256:sha(issue)}))});
  refused(null,{anchorBytes:Buffer.from('not json')});
  refused(null,{anchorBytes:Buffer.from('{}')});
});
test('owner session credentials: expected uid must be explicit',() => {
  const f = fixture();
  try {
    for (const expectedUid of [undefined,'0',-1,1.5,null,0x100000000,Number.MAX_SAFE_INTEGER]) {
      assert.throws(() => readOwnerSessionCredentials({directory:f.directory,expectedUid,anchorBytes:anchor}),GENERIC);
    }
    assert.throws(() => __testOnlyReadKeyFilesWithoutDigest({directory:f.directory}),GENERIC);
  } finally { f.done(); }
});
test('owner session credentials: every intermediate is zeroed on success and failure',() => {
  const alloc = Buffer.alloc, made = [];
  Buffer.alloc = (...args) => { const b = alloc(...args); made.push(b); return b; };
  try {
    const f = fixture();
    try {
      made.length = 0;
      const keys = readOwnerSessionCredentials({directory:f.directory,expectedUid:uid,anchorBytes:anchor});
      const intermediates = made.filter(b => b !== keys.issueKey && b !== keys.lookupKey);
      assert.ok(intermediates.length >= 2 && intermediates.every(b => b.every(byte => byte === 0)));
      assert.ok(keys.issueKey.equals(issue) && keys.lookupKey.equals(lookup));
      keys.issueKey.fill(0); keys.lookupKey.fill(0);
    } finally { f.done(); }
    for (const mutate of [replace(LOOKUP,Buffer.alloc(32,2),0o440),replace(LOOKUP,issue),replace(ISSUE,Buffer.alloc(31,1))]) {
      const g = fixture(mutate);
      try {
        made.length = 0;
        assert.throws(() => readOwnerSessionCredentials({directory:g.directory,expectedUid:uid,anchorBytes:anchor}),GENERIC);
        assert.ok(made.length >= 2 && made.every(b => b.every(byte => byte === 0)));
      } finally { g.done(); }
    }
    const h = fixture();
    try {
      made.length = 0;
      assert.throws(() => readOwnerSessionCredentials({directory:h.directory,expectedUid:uid,anchorBytes:Buffer.from('{}')}),GENERIC);
      assert.ok(made.length >= 4 && made.every(b => b.every(byte => byte === 0)));
    } finally { h.done(); }
  } finally { Buffer.alloc = alloc; }
});
test('owner session credentials: anchor must be a Buffer of at most 16384 bytes',() => {
  const f = fixture();
  try {
    for (const anchorBytes of [anchor.toString(),Buffer.concat([anchor,Buffer.alloc(16384)]),undefined,new Uint8Array(anchor)]) {
      assert.throws(() => readOwnerSessionCredentials({directory:f.directory,expectedUid:uid,anchorBytes}),GENERIC);
    }
    readOwnerSessionCredentials({directory:f.directory,expectedUid:0xFFFFFFFF === uid ? 0 : uid,anchorBytes:anchor}).issueKey.fill(0);
  } finally { f.done(); }
});
test('owner session credentials: a directory swapped for a symlink is refused',() => {
  const f = fixture((directory,root) => { mkdirSync(join(root,'moved')); });
  try {
    // At the call, the path is already a symlink to a valid directory: lstat refuses it.
    rmSync(f.directory,{recursive:true});
    mkdirSync(join(f.root,'other'),{mode:0o700});
    for (const [n,b] of [[ISSUE,issue],[LOOKUP,lookup]]) writeFileSync(join(f.root,'other',n),b,{mode:0o400});
    symlinkSync(join(f.root,'other'),f.directory);
    assert.throws(() => readOwnerSessionCredentials({directory:f.directory,expectedUid:uid,anchorBytes:anchor}),GENERIC);
  } finally { rmSync(f.root,{recursive:true,force:true}); }
});
test('owner session credentials: a directory replaced during the read is refused',() => {
  const f = fixture();
  const real = Buffer.alloc, swap = join(f.root,'swapped');
  let swapped = false;
  // Swap the directory after the first key buffer is allocated, i.e. mid-read.
  Buffer.alloc = (...args) => {
    const b = real(...args);
    if (!swapped && args[0] === 32) {
      swapped = true;
      renameSync(f.directory,swap); mkdirSync(f.directory,{mode:0o700});
      for (const [n,v] of [[ISSUE,issue],[LOOKUP,lookup]]) writeFileSync(join(f.directory,n),v,{mode:0o400});
    }
    return b;
  };
  try {
    assert.throws(() => readOwnerSessionCredentials({directory:f.directory,expectedUid:uid,anchorBytes:anchor}),GENERIC);
    assert.ok(swapped);
  } finally { Buffer.alloc = real; rmSync(swap,{recursive:true,force:true}); f.done(); }
});
