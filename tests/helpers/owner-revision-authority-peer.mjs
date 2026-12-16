// Local FD23 peer only. Python gates each complete RPC independently of
// the coordinator. The synthetic table owns the rows across restarts.
import assert from 'node:assert/strict';
import {createFreshnessDynamoClientCore} from '../../server/intake/freshness-dynamo-client-core.mjs';
import {inspectFreshnessTable} from '../../server/intake/freshness-table-inspection.mjs';
import {campaignRevisionFixtureEnabled} from '../../server/intake/operational-campaign-revision-fixture.mjs';
import {
  buildOperationalV2AuthorityResponse, captureOperationalV2AuthorityRequest,
  deriveOperationalV2AuthorityIdentity,
} from '../../server/intake/operational-v2-authority-protocol.mjs';
import {createOperationalV2FreshnessBindingGuard} from '../../server/intake/operational-v2-freshness-binding-guard.mjs';
import {parseStrictJson} from '../../server/intake/strict-json.mjs';
import {resolveRevisionWitnessBindings} from './owner-revision-cas.mjs';
import {withOwnerRevisionBackend} from './owner-revision-origin.mjs';

export async function serveOwnerRevision(method, body, handlers, authorize) {
  assert.ok(campaignRevisionFixtureEnabled());
  assert.ok(['reserve','observe','confirm'].includes(method));
  assert.ok(typeof body === 'string' && Buffer.byteLength(body) <= 8192);
  const parsed = parseStrictJson(Buffer.from(body), {maxBytes:8192, maxDepth:8});
  const request = captureOperationalV2AuthorityRequest(method, parsed);
  assert.equal(request.payload.operationType, 'campaign-revision');
  assert.equal(typeof authorize, 'function');
  const {backend} = handlers;
  assert.equal(await handlers.authorizeRevision(method, body, authorize), true);

  // Resolve signed observations locally, after authorization. The request
  // never selects the table, generation or root used for a transaction.
  const {bindings, guard} = await withOwnerRevisionBackend(backend, async verifiedHandover => {
    const bindings = await resolveRevisionWitnessBindings(backend, (kind, url, payload) => {
      assert.equal(kind, 'observer');
      return handlers.observer(url, payload);
    });
    const selection = {bindings, verifiedHandover};
    assert.deepEqual(request.identity, deriveOperationalV2AuthorityIdentity(selection));
    return {bindings, guard:createOperationalV2FreshnessBindingGuard(selection)};
  });

  const timeoutMs = 5000;
  const client = {
    send(command, {abortSignal}) {
      // The fixture's core builds the same STATE + OP transaction. Only
      // the V2 guard can append the root and GENV2 conditions to it.
      return withOwnerRevisionBackend(backend, async () => {
        const wrapped = guard.wrap(command);
        const name = wrapped.command.constructor.name;
        assert.ok(name === 'DescribeTableCommand' ||
          name === (method === 'observe' ? 'TransactGetItemsCommand' : 'TransactWriteItemsCommand'));
        abortSignal.throwIfAborted();
        const response = await handlers.dynamo(name, wrapped.command.input);
        abortSignal.throwIfAborted();
        return wrapped.unwrap(response);
      });
    },
  };
  const inspect = () => inspectFreshnessTable({client, anchor:bindings.identity.table, timeoutMs});
  const core = createFreshnessDynamoClientCore({client, identity:bindings.main.identity, timeoutMs});
  try {
    assert.ok((await inspect()).matches);
    const result = await core[method](request.payload);
    assert.equal(result.transport, 'RESPONSE_RECEIVED');
    assert.ok((await inspect()).matches);
    const reply = buildOperationalV2AuthorityResponse(method, request, body, result);
    assert.equal(await handlers.finishRevision(reply, authorize), true);
    return Buffer.from(JSON.stringify(reply));
  } finally {
    core.close();
  }
}
