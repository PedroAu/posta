// V5 can only narrow an independently pinned live selection.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {readOperationalLoginCandidate} from './operational-auth-domain.mjs';
import {canonicalOwnerSessionAnchorBytes,ownerSessionContext,ownerSessionCredentialSupported} from './owner-session-profile.mjs';

const unavailable = () => { throw new Error('Perfil de sessão indisponível.'); };

export function assertOwnerSessionSelection(profile,live) {
  const context = ownerSessionContext(profile);
  if (!isDeepStrictEqual(context.selection,live)) unavailable();
  return context.anchor;
}

export function bindOwnerSessionSnapshot(profile,bytes,{integrityKey,mainDev,mainIno}) {
  const {anchor} = ownerSessionContext(profile);
  if (!Buffer.isBuffer(bytes) || !canonicalOwnerSessionAnchorBytes(anchor).equals(bytes) ||
      mainDev !== anchor.mainDev || mainIno !== anchor.mainIno ||
      !Buffer.isBuffer(integrityKey) || integrityKey.length !== 32 ||
      createHash('sha256').update(integrityKey).digest('hex') !== anchor.integrityKeySha256) unavailable();
  return anchor;
}

export function requireEmptyOwnerSessionGenesis(db,profile) {
  const {anchor,selection} = ownerSessionContext(profile);
  const user = readOperationalLoginCandidate(db,anchor,{payload:{email:anchor.ownerEmail}});
  try {
    if (!user || user.id !== selection.archive.actor || !ownerSessionCredentialSupported(user.password)) unavailable();
  } finally { user?.password_bytes.fill(0); }
  if (!db.isTransaction || db.prepare(`SELECT 1 FROM main.sessions
    UNION ALL SELECT 1 FROM main.login_operations
    UNION ALL SELECT 1 FROM main.logout_operations
    UNION ALL SELECT 1 FROM main.logout_operation_keys LIMIT 1`).get()) unavailable();
}
