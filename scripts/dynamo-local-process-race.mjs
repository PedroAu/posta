// Independent fixture processes contend only against DynamoDB Local.
import { fork } from 'node:child_process';
import { PutItemCommand } from '@aws-sdk/client-dynamodb';
import { createFreshnessDynamoClientCore } from '../server/intake/freshness-dynamo-client-core.mjs';

export async function runProcessRaces({ client, table }) {
  for (let i = 0; i < 5; i++) {
    const store = `process${i}`;
    const identity = { table, installationId: 'race', storeId: store, generationId: 'g', epochId: 'e' };
    await client.send(new PutItemCommand({ TableName: table, Item: { pk: { S: `INSTALL#race#STORE#${store}` }, sk: { S: 'STATE' }, protocol: { N: '1' }, installation_id: { S: 'race' }, store_id: { S: store }, generation_id: { S: 'g' }, epoch_id: { S: 'e' }, version: { N: '0' }, position: { N: '0' }, commitment: { S: 'a'.repeat(64) }, state: { S: 'CONFIRMED' } } }));
    const children = ['reserve', 'barrier'].map(role => fork(new URL('./dynamo-local-race-worker.mjs', import.meta.url), [table, store, role], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }));
    const exits = children.map(child => new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal }))));
    let timer;
    try {
      const results = await new Promise((resolve, reject) => {
        const ready = [false, false], results = [null, null];
        let sent = false;
        timer = setTimeout(() => reject(new Error('fixture race timeout')), 10000);
        children.forEach((child, index) => {
          child.on('error', () => reject(new Error('fixture worker unavailable')));
          child.on('exit', () => { if (!results[index]) reject(new Error('fixture worker exited')); });
          child.on('message', message => {
            if (message?.status === 'ready') {
              ready[index] = true;
              if (!sent && ready.every(Boolean)) { sent = true; children.forEach(process => process.send('go')); }
            } else if (sent && !results[index] && ['RESPONSE_RECEIVED', 'UNKNOWN'].includes(message?.transport) && message.clean === false && message.ack === false) {
              results[index] = message;
              if (results.every(Boolean)) resolve(results);
            } else reject(new Error('fixture worker result unavailable'));
          });
        });
      });
      clearTimeout(timer);
      const winners = results.map((outcome, index) => outcome.transport === 'RESPONSE_RECEIVED' ? index : -1).filter(index => index >= 0);
      if (winners.length !== 1) throw new Error('fixture process race unavailable');
      const role = winners[0] === 0 ? 'reserve' : 'barrier';
      const request = { operationId: role, operationType: role === 'reserve' ? 'nonce' : 'checkpoint', expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) };
      const observer = createFreshnessDynamoClientCore({ client, identity, timeoutMs: 5000 });
      try { if ((await observer.observe(request)).remoteState !== (role === 'reserve' ? 'PREPARED' : 'CANCELLING')) throw new Error('fixture process race state unavailable'); }
      finally { observer.close(); }
    } finally {
      clearTimeout(timer);
      children.forEach(child => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
      await Promise.all(exits);
    }
  }
  return 5;
}
