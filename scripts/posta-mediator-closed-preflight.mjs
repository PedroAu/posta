#!/usr/bin/env node
// Negative-only systemd preflight. Observing a canonical 503 proves neither
// mediator identity nor mTLS/challenge verification, so this command always
// exits non-zero.
import { runFixedClosedMediatorPreflight } from "../server/intake/closed-mediator-preflight.mjs";

try {
	await runFixedClosedMediatorPreflight();
} catch {}
process.stderr.write("posta mediator remains closed; supervisor blocked\n");
process.exitCode = 1;
