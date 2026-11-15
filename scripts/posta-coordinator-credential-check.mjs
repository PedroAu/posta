#!/usr/bin/env node
// One-shot, closed diagnostic. No arguments, network, database, queue or AWS.
import { runProtectedCoordinatorCredentialCheck } from "../server/intake/protected-coordinator-credential.mjs";

if (process.argv.length !== 2) process.exitCode = 1;
else {
  try {
    const result = runProtectedCoordinatorCredentialCheck();
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stderr.write("protected coordinator credential unavailable\n");
    process.exitCode = 1;
  }
}
