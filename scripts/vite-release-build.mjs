// Keep release builds independent of NODE_ENV from a developer's shell or
// local .env file. Use Node and the project's installed Vite on every OS.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.argv.length !== 2) {
  console.error('O build de release não aceita argumentos adicionais.');
  process.exitCode = 1;
} else {
  const vite = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url));
  const result = spawnSync(process.execPath, [vite, 'build', '--mode', 'production'], {
    env: { ...process.env, NODE_ENV: 'production' },
    stdio: 'inherit',
  });
  if (result.error) console.error(`Falha ao executar o build: ${result.error.message}`);
  process.exitCode = result.status ?? 1;
}
