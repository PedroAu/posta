// Synthetic test child. All keys and identities sent to it are test fixtures.
import { createPublicKey } from 'node:crypto';
import { existsSync, statSync, writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { verifyGenerationHandover } from '../../server/intake/generation-handover.mjs';
import { inspectExperimentalRecoveredGenerationCopy, prepareExperimentalGenerationCopies, stageExperimentalGenerationCopy } from '../../server/intake/generation-copy-candidate.mjs';
import { inspectExperimentalGenerationHandoverRecovery } from '../../server/intake/experimental-generation-handover-recovery.mjs';
import { DynamoDBClient, TransactGetItemsCommand } from '@aws-sdk/client-dynamodb';

process.once('message', async input => {
  try {
    const verification = { ...input.verification, publicKey: createPublicKey(input.verification.publicKeyPem) };
    delete verification.publicKeyPem;
    const verified = verifyGenerationHandover(verification);
    const authority = { async reserve() {}, async confirm() {}, async observe() {} };
    const oldOptions = { ...input.oldOptions, integrityKey: Buffer.from(input.oldOptions.integrityKey, 'hex'), authority };
    if (input.mode === 'prepare' || input.mode === 'interrupt-before-commit') {
      const sourceDb = new DatabaseSync(input.sourcePath, { readOnly: true });
      try {
        let copies;
        const guard = () => {
          if (input.mode === 'interrupt-before-commit' && copies && existsSync(`${copies.stagedPath}-journal`) && statSync(`${copies.stagedPath}-journal`).size > 512) {
            writeSync(1, `${JSON.stringify({ copies })}\n`);
            process.kill(process.pid, 'SIGSTOP');
          }
          return true;
        };
        copies = await prepareExperimentalGenerationCopies({ sourceDb, parentDirectory: input.recovery.parentDirectory, assertFence: guard });
        await stageExperimentalGenerationCopy({ copies, verified, oldOptions, newIntegrityKey: Buffer.from(input.newIntegrityKey, 'hex'), newPolicyVersion: input.recovery.newPolicyVersion });
        sourceDb.close();
        process.send({ copies });
        // Parent terminates this preparer after receiving the durable outputs.
        setInterval(() => {}, 1000);
        return;
      } finally { try { sourceDb.close(); } catch {} }
    }
    let result;
    if (input.mode === 'inspect-remote') {
      if (process.env.NODE_ENV !== 'test' || process.env.POSTA_DYNAMO_LOCAL_HANDOVER_TEST !== '1') throw new Error('fixture unavailable');
      const client = new DynamoDBClient({ endpoint: 'http://127.0.0.1:18000', region: 'us-east-2', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' }, maxAttempts: 1 });
      try {
        result = await inspectExperimentalGenerationHandoverRecovery({ verified, recovery: { ...input.recovery, oldOptions, newIntegrityKey: Buffer.from(input.newIntegrityKey, 'hex') }, assertFence: () => true, observe: request => client.send(new TransactGetItemsCommand(request)) });
      } finally { client.destroy(); }
    } else result = await inspectExperimentalRecoveredGenerationCopy({ ...input.recovery, verified, oldOptions, newIntegrityKey: Buffer.from(input.newIntegrityKey, 'hex'), assertFence: () => true });
    process.send({ result });
  } catch { process.send({ error: 'inspection unavailable' }); }
  process.disconnect();
});
