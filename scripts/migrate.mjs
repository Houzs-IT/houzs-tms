import postgres from 'postgres';
import { readMigrations, runMigrations } from './lib/run-migrations.mjs';

const url = process.env.MIGRATION_DATABASE_URL;
if (url === undefined || url === '') {
  console.error('Set MIGRATION_DATABASE_URL to the migration login of the database to change.');
  process.exit(1);
}

const sql = postgres(url, { max: 1, onnotice: () => undefined });
try {
  const applied = await runMigrations(sql, readMigrations('migrations'));
  console.log(applied.length === 0 ? 'Nothing to run.' : `Ran ${applied.length}:\n${applied.join('\n')}`);
} finally {
  await sql.end();
}
