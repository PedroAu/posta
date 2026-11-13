import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('ensaio SNS isolado usa somente mensagens e recursos sintéticos', () => {
  execFileSync('python3', [fileURLToPath(new URL('./sns_dlq_drill_test.py', import.meta.url))], { stdio: 'pipe' });
});
