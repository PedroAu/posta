// Cross-language vector: the Python launcher re-encodes these anchors and must
// produce the same bytes and SHA-256 as the Node canonical encoders.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {canonicalMainCheckpointV2AnchorBytes} from '../server/intake/main-checkpoint-v2-anchor.mjs';
import {canonicalOwnerSessionAnchorBytes} from '../server/intake/owner-session-profile.mjs';

const vectors = JSON.parse(readFileSync(new URL('./fixtures/owner-anchor-canonical-vectors.json',import.meta.url),'utf8'));

for (const [name,encode] of [['v4',canonicalMainCheckpointV2AnchorBytes],['v5',canonicalOwnerSessionAnchorBytes]]) {
  test(`${name} anchor vector matches the Node canonical encoding`,() => {
    const {anchor,canonical,sha256} = vectors[name];
    const bytes = encode(anchor);
    assert.equal(bytes.toString('ascii'),canonical);
    assert.equal(createHash('sha256').update(bytes).digest('hex'),sha256);
    assert.ok(canonical.endsWith('}\n'));
  });
}
