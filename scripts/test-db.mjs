import { execFileSync, spawnSync } from 'node:child_process';

const SUITES = [
  ['--test', 'scripts/db/migrations.test.mjs'],
  ['scripts/db/prepare-endpoint-tests.mjs'],
  ['node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.db.config.mjs'],
];

const compose = (...args) => ['compose', '-f', 'scripts/db/compose.yml', ...args];
const docker = (args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

let status = 1;
try {
  docker(compose('up', '--detach', '--wait', '--quiet-pull'));
  const address = docker(compose('port', 'postgres', '5432'));
  const env = { ...process.env, TMS_TEST_DATABASE_URL: `postgres://postgres:local-test-only@${address}/houzs_tms_test` };
  const results = SUITES.map((suite) => spawnSync(process.execPath, suite, { stdio: 'inherit', env }).status);
  status = results.every((result) => result === 0) ? 0 : 1;
} finally {
  docker(compose('down', '--volumes'));
}
process.exit(status);
