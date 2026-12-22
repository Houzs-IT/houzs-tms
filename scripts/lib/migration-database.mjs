import postgres from 'postgres';
import { databaseOptions } from './database-address.mjs';

/** Runs the work on the database in MIGRATION_DATABASE_URL. An address that cannot be read is never printed, because it holds the password. */
export async function onMigrationDatabase(work) {
  const options = databaseOptions(process.env.MIGRATION_DATABASE_URL ?? '');
  if (options === null) {
    console.error('MIGRATION_DATABASE_URL is not valid. Special characters in the password must be percent-encoded.');
    process.exitCode = 1;
    return;
  }
  const sql = postgres({ ...options, max: 1, onnotice: () => undefined });
  try {
    await work(sql);
  } finally {
    await sql.end();
  }
}
