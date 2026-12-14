// Measured candidate entry. No database library or service channel.
import { createHash } from 'node:crypto';
import { fstatSync, readSync } from 'node:fs';
import { observeClosedE2Pair } from './posta-closed-e2-paired-observation.mjs';
import {loadOperationalDomainCoordinatorChannel, runOperationalDomainRequestLoop} from '/workspace/server/intake/operational-domain-channel.mjs';
import {campaignRevisionOperationIdValid, campaignRevisionWriteOperation, captureCampaignRevisionWritePayload} from '/workspace/server/campaign-revision-write-contract.mjs';

function original(fd) {
  const first = fstatSync(fd, { bigint: true });
  if (!first.isFile() || first.uid !== 23101n || first.gid !== 23101n ||
      first.mode !== 0o100444n || first.nlink !== 1n || first.size < 512n || first.size > 67108864n) {
    throw new Error('CLOSED E2 original descriptor mismatch');
  }
  const digest = createHash('sha256');
  const buffer = Buffer.alloc(65536);
  for (let offset = 0; offset < Number(first.size);) {
    const count = readSync(fd, buffer, 0, Math.min(buffer.length, Number(first.size) - offset), offset);
    if (count === 0) throw new Error('CLOSED E2 original ended early');
    digest.update(buffer.subarray(0, count));
    offset += count;
  }
  const last = fstatSync(fd, { bigint: true });
  if (last.ino !== first.ino || last.dev !== first.dev || last.size !== first.size ||
      last.ctimeNs !== first.ctimeNs || last.mtimeNs !== first.mtimeNs || last.mode !== first.mode ||
      last.uid !== first.uid || last.gid !== first.gid || last.nlink !== first.nlink) {
    throw new Error('CLOSED E2 original descriptor drifted');
  }
  return {fd, dev:String(first.dev), ino:String(first.ino), sha256:digest.digest('hex')};
}

if (process.version !== 'v22.23.5' || process.geteuid() !== 23101 || process.getegid() !== 23101) {
  throw new Error('CLOSED E2 Node identity mismatch');
}

const paired = process.env.POSTA_CLOSED_E2_PAIR_SHA256 !== undefined;
if (paired) await observeClosedE2Pair('coordinator', false);

console.log(JSON.stringify({protocol:'POSTA_CLOSED_E2_NODE_OBSERVATION_V1',
  pid:process.pid, invocation:process.env.INVOCATION_ID, node:process.version,
  source:original(9), target:original(4), fixtureOnly:true, selectionActive:false,
  scopeAvailable:false, authorityCurrent:false, sqliteOpened:false, send:false}));

// Keep the exact systemd PID observable without creating a listening channel.
if (!paired) {
  await new Promise(resolve=>setTimeout(resolve,5000));
} else {
  const channel = loadOperationalDomainCoordinatorChannel();
  let denied = false;
  try {
    await runOperationalDomainRequestLoop(channel, request => {
    const payload = request.payload;
    if (request.operation !== campaignRevisionWriteOperation ||
        !campaignRevisionOperationIdValid(request.operationId) ||
        typeof request.session !== 'string' || !/^[a-f0-9]{64}$/.test(request.session) ||
        !payload || Object.keys(payload).length !== 2 || payload.campaign !== 'campaign' ||
        captureCampaignRevisionWritePayload(payload.request).action !== 'review') {
      throw new Error('CLOSED E2 request unavailable');
    }
    console.log(JSON.stringify({protocol:'POSTA_CLOSED_E2_FD7_DENIAL_V1', role:'coordinator',
      pid:process.pid, operationId:request.operationId, operation:request.operation, status:503,
      sqliteOpened:false, authorityCurrent:false, send:false}));
    denied = true;
    throw new Error('CLOSED E2 request unavailable');
    });
  } catch (error) {
    if (!denied) throw error;
  }
}
