import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('verificação isolada da cópia S3 exercita checksum e SQLite sintético', () => {
  execFileSync('python3', [fileURLToPath(new URL('./verify_isolated_s3_sqlite_test.py', import.meta.url))], { stdio: 'pipe' });
});
