// One denial-only review ingress in the authenticated CLOSED E2 pair fixture.
import {observeClosedE2Pair} from './posta-closed-e2-paired-observation.mjs';
import {loadOperationalDomainApplicationChannel, requestOperationalDomainOperation} from '/workspace/server/intake/operational-domain-channel.mjs';
import {campaignRevisionOperationIdValid, campaignRevisionWriteOperation, captureCampaignRevisionWritePayload} from '/workspace/server/campaign-revision-write-contract.mjs';
import {parseStrictJson} from '/workspace/server/intake/strict-json.mjs';

// The selected application bundle supplies this allowlisted builtin require.
const {createServer} = require('node:http');

await observeClosedE2Pair('application', false);
const channel = loadOperationalDomainApplicationChannel();
const unavailable = Buffer.from('{"error":"Operação indisponível."}');
let attempted = false;
let origin;

const server = createServer(async (request, response) => {
  const deny = (status, operationId) => {
    if (operationId) response.once('finish', () => console.log(JSON.stringify({
      protocol:'POSTA_CLOSED_E2_HTTP_DENIAL_V1', pid:process.pid, operationId,
      status:response.statusCode, send:false,
    })));
    response.writeHead(status, {'Cache-Control':'no-store', 'Content-Type':'application/json; charset=utf-8',
      ...(operationId ? {'X-Posta-Operation-Id':operationId} : {})});
    response.end(unavailable);
  };
  const match = /^\/api\/campaigns\/(campaign)\/revision-operations\/([^/?#]+)$/.exec(request.url ?? '');
  const operationId = match?.[2];
  if (attempted || request.method !== 'POST' || !match || !campaignRevisionOperationIdValid(operationId) ||
      request.headers.origin !== origin || request.headers['content-type'] !== 'application/json') {
    deny(503);
    return;
  }
  const sessions = (request.headers.cookie ?? '').split(';').map(value => value.trim())
    .filter(value => value.startsWith('posta_session='));
  const cookie = sessions.length === 1 && /^posta_session=([a-f0-9]{64})$/.exec(sessions[0]);
  if (!cookie) {
    deny(503, operationId);
    return;
  }
  attempted = true;
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 8192) throw new Error('CLOSED E2 body too large');
      chunks.push(chunk);
    }
    const body = parseStrictJson(Buffer.concat(chunks), {maxBytes:8192, maxDepth:5});
    const review = captureCampaignRevisionWritePayload(body);
    if (review.action !== 'review') throw new Error('CLOSED E2 action unavailable');
    const result = await requestOperationalDomainOperation(channel, {
      operation:campaignRevisionWriteOperation, operationId, session:cookie[1],
      payload:{campaign:'campaign', request:review},
    });
    if (result.status !== 503 || result.result?.error !== 'Operação indisponível.') {
      throw new Error('CLOSED E2 denial mismatch');
    }
    console.log(JSON.stringify({protocol:'POSTA_CLOSED_E2_FD7_DENIAL_V1', role:'application',
      pid:process.pid, operationId, status:503, fd7Response:true, send:false}));
    deny(503, operationId);
  } catch {
    deny(503, operationId);
  } finally {
    server.close();
  }
});
server.listen(0, '127.0.0.1', () => {
  origin = `http://127.0.0.1:${server.address().port}`;
  console.log(JSON.stringify({protocol:'POSTA_CLOSED_E2_HTTP_READY_V1', pid:process.pid, origin,
    route:'review-only', send:false}));
});
