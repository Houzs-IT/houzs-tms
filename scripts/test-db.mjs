import { execFileSync, spawnSync } from 'node:child_process';

const compose = (...args) => ['compose', '-f', 'scripts/db/compose.yml', ...args];
const docker = (args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

let status = 1;
try {
  docker(compose('up', '--detach', '--wait', '--quiet-pull'));
  const address = docker(compose('port', 'postgres', '5432'));
  const run = spawnSync(process.execPath, ['--test', 'scripts/db/migrations.test.mjs'], {
    stdio: 'inherit',
    env: { ...process.env, TMS_TEST_DATABASE_URL: `postgres://postgres:local-test-only@${address}/houzs_tms_test` },
  });
  status = run.status ?? 1;
} finally {
  docker(compose('down', '--volumes'));
}
process.exit(status);
