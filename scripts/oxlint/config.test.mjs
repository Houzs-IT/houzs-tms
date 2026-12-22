import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';

const OXLINT = 'node_modules/oxlint/bin/oxlint';

const PLANTED = `/* eslint-disable */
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
`;

const EXPECTED = [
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

it('.oxlintrc.json loads the house rules and the type-aware rules, and eslint-disable cannot turn them off', () => {
  const folder = mkdtempSync(join('test', 'planted-'));
  try {
    const file = join(folder, 'planted.ts');
    writeFileSync(file, PLANTED);
    const run = spawnSync(process.execPath, [OXLINT, '-f', 'json', file], { encoding: 'utf8' });
    const codes = JSON.parse(run.stdout).diagnostics.map(({ code }) => code);
    assert.deepEqual([...new Set(codes)].sort(), EXPECTED);
    assert.equal(run.status, 1);
  } finally {
    rmSync(folder, { recursive: true });
  }
});
