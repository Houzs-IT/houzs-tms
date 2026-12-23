import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { it } from 'node:test';

const CONFIG = '.oxlintrc.json';
const PLUGIN = 'scripts/oxlint/houzs-plugin.mjs';
const OXLINT = resolve('node_modules/oxlint/bin/oxlint');
const [LINTER, ...LINT_FLAGS] = JSON.parse(readFileSync('package.json', 'utf8')).scripts.lint.split(' ');

const TSCONFIG = JSON.stringify({
  compilerOptions: { target: 'ES2022', module: 'NodeNext', strict: true, noEmit: true, types: [] },
  include: ['src/**/*.ts'],
});

const PLANTED = `/* eslint-disable */
import connect from 'postgres';
import { orders } from './schema';
export const client = connect('address');
export const query = (db: { from: (table: string) => string }): string => db.from(orders);
enum Level { VIEW = 'view' }
// this explains the next line
export const same = (raw: string): boolean => raw === Level.VIEW;
export function wait(): void {
  setTimeout(() => undefined, 10);
}
export const userVM = 1;
export function forget(): void {
  Promise.resolve(1);
}
export const never = (value: string): number => value as never;
export const loose = (value: any): string => value.name;
const _leftover = 1;
function _dead(): void { return; }
export const first = (kept: string, _extra: string): string => kept;
`;

const EXPECTED = [
  'eslint(no-unused-vars)',
  'houzs(company-scope)',
  'houzs(counted-database-client)',
  'houzs(no-abbreviated-names)',
  'houzs(no-as-never)',
  'houzs(no-imperative-timers)',
  'houzs(no-prose-comments)',
  'typescript(no-explicit-any)',
  'typescript(no-floating-promises)',
  'typescript(no-unsafe-enum-comparison)',
  'typescript(no-unsafe-member-access)',
  'typescript(no-unsafe-return)',
];

const UNUSED = ['_dead', '_extra', '_leftover'];

const PLANTED_TABLE = "export const orders = 'orders';\n";

const PLANTED_CONFIG = 'export const loose = (value: any): number => value;\n';

function lintProject(files) {
  const folder = mkdtempSync(join(tmpdir(), 'houzs-lint-'));
  try {
    symlinkSync(resolve('node_modules'), join(folder, 'node_modules'), 'junction');
    for (const [path, text] of Object.entries({ 'tsconfig.json': TSCONFIG, ...files })) {
      mkdirSync(join(folder, dirname(path)), { recursive: true });
      writeFileSync(join(folder, path), text);
    }
    for (const path of [CONFIG, PLUGIN]) {
      mkdirSync(join(folder, dirname(path)), { recursive: true });
      copyFileSync(path, join(folder, path));
    }
    return spawnSync(process.execPath, [OXLINT, ...LINT_FLAGS, '-f', 'json'], { cwd: folder, encoding: 'utf8' });
  } finally {
    rmSync(folder, { recursive: true });
  }
}

it('npm run lint reports the house rules, the type-aware rules and unused _ names, and eslint-disable cannot turn them off', () => {
  assert.equal(LINTER, 'oxlint');
  const run = lintProject({ 'src/planted.ts': PLANTED, 'src/schema.ts': PLANTED_TABLE, 'vitest.config.ts': PLANTED_CONFIG });
  const { diagnostics } = JSON.parse(run.stdout);
  const unused = diagnostics.filter(({ code }) => code === 'eslint(no-unused-vars)').map(({ message }) => message);
  assert.deepEqual(unused.map((message) => /'([^']+)'/.exec(message)?.[1]).sort(), UNUSED);
  assert.deepEqual(unused.filter((message) => message.includes('should match')), []);
  assert.ok(diagnostics.some(({ filename }) => filename === 'vitest.config.ts'));
  assert.deepEqual([...new Set(diagnostics.map(({ code }) => code))].sort(), EXPECTED);
  assert.equal(run.status, 1);
});

it('npm run lint skips another copy of the repo inside the folder', () => {
  const run = lintProject({
    'src/clean.ts': 'export const one = 1;\n',
    [`copy/${CONFIG}`]: readFileSync(CONFIG, 'utf8'),
    'copy/src/planted.ts': PLANTED,
    'copy/vitest.config.ts': PLANTED_CONFIG,
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});
