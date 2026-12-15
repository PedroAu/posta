import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {load} from './bench/ac9-schedule-phase-loader.mjs';

// Run on every developer platform, before the Linux-only FD7 workload.
for (const [file,phase] of [
  ['operational-main-coordinator-context-engine.mjs','step-execute-inclusive'],
  ['schedule-materialization-v2.mjs','readset-materialization'],
]) {
  test('schedule diagnostic accepts reviewed bytes and rejects drift in '+file,async () => {
    const url = new URL('../server/intake/'+file,import.meta.url);
    const source = await readFile(url);
    const apply = bytes => load(url.href,{},async () => ({format:'module',source:bytes}));
    const result = await apply(source);
    assert.equal(result.shortCircuit,true);
    assert.equal(result.format,'module');
    assert.ok(result.source.includes('globalThis.__ac9ScheduleTrace?.record("'+phase+'"'));
    await assert.rejects(apply(Buffer.concat([source,Buffer.from(' ')])),/source hash drift/);
  });
}
