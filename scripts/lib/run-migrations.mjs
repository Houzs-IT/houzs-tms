import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { IRREVERSIBLE } from './migrations.mjs';

const ONE_RUN_AT_A_TIME = 20_261_222;

export function readMigrations(folder) {
  return readdirSync(folder)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(folder, name), 'utf8') }));
}

export const checksum = (text) => createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex');

const REVERSAL_START = '-- REVERSAL:';

function reversalSql(text) {
  if (IRREVERSIBLE.test(text)) return '';
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(REVERSAL_START));
  if (start === -1) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => !line.startsWith('--'));
  const block = end === -1 ? rest : rest.slice(0, end);
  return [lines[start].slice(REVERSAL_START.length), ...block.map((line) => line.slice(2))].join('\n').trim();
}

const inOneTransaction = (sql, work) =>
  sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${ONE_RUN_AT_A_TIME})`;
    await tx`SET LOCAL lock_timeout = '5s'`;
    return work(tx);
  });

const prepareHistory = (tx) =>
  tx.unsafe(`
    CREATE SCHEMA IF NOT EXISTS tms;
    CREATE TABLE IF NOT EXISTS tms.schema_migrations (
      name text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
  `);

async function applyOnce(tx, { name, text }) {
  const [done] = await tx`SELECT checksum FROM tms.schema_migrations WHERE name = ${name}`;
  if (done === undefined) {
    await tx.unsafe(text);
    await tx`INSERT INTO tms.schema_migrations (name, checksum) VALUES (${name}, ${checksum(text)})`;
    return true;
  }
  if (done.checksum !== checksum(text)) throw new Error(`${name} was changed after it ran. Add a new migration instead.`);
  return false;
}

/** Runs each migration that has not run yet, one transaction per file, and returns their names. */
export async function runMigrations(sql, migrations) {
  await inOneTransaction(sql, prepareHistory);
  const applied = [];
  for (const migration of migrations) {
    if (await inOneTransaction(sql, (tx) => applyOnce(tx, migration))) applied.push(migration.name);
  }
  return applied;
}

/** The reversal was refused before anything changed. */
export class ReversalRefused extends Error {
  constructor(reason) {
    super(`Nothing was changed. ${reason}`);
  }
}

async function newestRun(tx) {
  const [{ table }] = await tx`SELECT to_regclass('tms.schema_migrations') AS table`;
  if (table === null) return undefined;
  const [newest] = await tx`SELECT name, checksum FROM tms.schema_migrations ORDER BY applied_at DESC, name DESC LIMIT 1`;
  return newest;
}

/** Reverses the migration that ran last and forgets that it ran, in one transaction. The name must match it, so nobody reverses another one by mistake. */
export const reverseNewestMigration = (sql, migrations, name) =>
  inOneTransaction(sql, async (tx) => {
    const newest = await newestRun(tx);
    if (newest === undefined) throw new ReversalRefused('No migration has run.');
    if (newest.name !== name) throw new ReversalRefused(`The newest migration that has run is ${newest.name}.`);
    const file = migrations.find((migration) => migration.name === name);
    if (file === undefined) throw new ReversalRefused(`${name} is not in the migrations folder.`);
    if (newest.checksum !== checksum(file.text)) throw new ReversalRefused(`${name} was changed after it ran.`);
    const reversal = reversalSql(file.text);
    if (reversal === '') throw new ReversalRefused(`${name} cannot be reversed.`);
    await tx.unsafe(reversal);
    await tx`DELETE FROM tms.schema_migrations WHERE name = ${name}`;
  });
