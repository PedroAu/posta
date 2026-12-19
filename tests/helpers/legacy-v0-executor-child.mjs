// Story 1.1.2 · E6 test child. Reads non-secret options from stdin and the
// credentials from descriptor 3, exactly like the CLI. `crashAt` is the only
// addition: the process exits with 42 at that point without any reply.
import { readFileSync } from 'node:fs';
import { Refusal, readCredentialsFromFd, registerActiveCopy, rollbackExecutor, runExecutor } from '../../scripts/legacy-v0-migration-executor.mjs';

try {
  const request = JSON.parse(readFileSync(0, 'utf8'));
  let output;
  if (request.command === 'rollback') output = await rollbackExecutor(request.options);
  else if (request.command === 'register-active') output = await registerActiveCopy(request.options);
  else {
    const credentials = readCredentialsFromFd(3);
    output = await runExecutor({ ...request.options, credentials, crashAt: request.crashAt ?? null });
  }
  process.stdout.write(JSON.stringify(output));
} catch (error) {
  process.stdout.write(JSON.stringify({ result: 'refused', reason: error instanceof Refusal ? error.code : 'internal_failure' }));
}
