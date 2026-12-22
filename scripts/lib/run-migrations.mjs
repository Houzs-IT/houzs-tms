import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ONE_RUN_AT_A_TIME = 20_261_222;

export function readMigrations(folder) {
  return readdirSync(folder)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(folder, name), 'utf8') }));
}

export const checksum = (text) => createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex');

export function reversalSql(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith('-- REVERSAL'));
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => !line.startsWith('--'));
  return rest
    .slice(0, end === -1 ? rest.length : end)
    .map((line) => line.slice(2))
    .join('\n');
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
      applied_at timestamptz NOT NULL DEFAULT now()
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
