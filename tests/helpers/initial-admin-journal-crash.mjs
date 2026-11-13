// Isolated fixture: credentials and signing keys are synthetic. The parent
// kills this process only after the local DynamoDB transaction completes.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DynamoDBClient, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { authorityAnchorSigningBytes } from '../../server/intake/signed-authority-anchor.mjs';
import { mediatorBindingBytes } from '../../server/intake/mediator-composition-candidate.mjs';
import { verifyFreshnessAdminBinding, buildFreshnessRootInitialProvision } from '../../server/intake/freshness-admin-root-protocol.mjs';
import { initializeExperimentalInitialJournal, createExperimentalInitialProvisionJournal } from '../../server/intake/experimental-initial-provision-journal.mjs';

if (process.env.NODE_ENV !== 'test' || process.env.POSTA_DYNAMO_LOCAL_ADMIN_TEST !== '1' || !process.argv[2]) throw new Error('fixture unavailable');
const dir = process.argv[2], keys = generateKeyPairSync('ed25519');
const table = { account: '620444453976', region: 'us-east-2', tableName: 'posta-fixture', tableId: '01234567-89ab-cdef-0123-456789abcdef' };
function make(generationId, epochId) {
  const payload = { format: 1, installationId: 'i', storeId: 's', rootVersion: '1', table };
  const anchor = authorityAnchorSigningBytes(payload), anchorDigest = createHash('sha256').update(anchor).digest('hex');
  const binding = { installationId: 'i', storeId: 's', generationId, epochId, apiId: 'abcde', certificateSha256: 'f'.repeat(64), anchorDigest, rootVersion: '1' };
  const bytes = mediatorBindingBytes(binding), bindingDigest = createHash('sha256').update(bytes).digest('hex');
  const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' });
  const bundle = { envelope: { payload, signature: sign(null, anchor, keys.privateKey).toString('base64url') }, binding, bindingSignature: sign(null, bytes, keys.privateKey).toString('base64url'), expectedAnchorDigest: anchorDigest, expectedBindingDigest: bindingDigest, expectedRootVersion: '1', publicKeyPem };
  const pins = { publicKeyPem, rootVersion: '1', anchorDigest, bindingDigest, installationId: 'i', storeId: 's', generationId, epochId };
  return { bundle, pins };
}
const saved = { pending: make('g1', 'e1'), barrier: make('g2', 'e2') };
writeFileSync(join(dir, 'synthetic-bindings.json'), JSON.stringify(saved), { mode: 0o600 });
const verify = value => verifyFreshnessAdminBinding(Buffer.from(JSON.stringify(value.bundle)), value.pins);
const pending = verify(saved.pending), barrier = verify(saved.barrier);
const db = new DatabaseSync(join(dir, 'journal.sqlite'));
initializeExperimentalInitialJournal(db);
const client = new DynamoDBClient({ endpoint: 'http://127.0.0.1:18000', region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1 });
const admin = {
  async provision(value) {
    await client.send(new TransactWriteItemsCommand(buildFreshnessRootInitialProvision(value)));
    process.stdout.write('remote-committed\n');
    return new Promise(() => setInterval(() => {}, 1000));
  },
  async installInitialBarrier() { throw new Error('fixture unavailable'); },
};
await createExperimentalInitialProvisionJournal({ db, administrator: admin, pending, barrier }).provision();
