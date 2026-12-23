import postgres from 'postgres';
import { testDatabaseOptions } from '../lib/database-address.mjs';
import { readMigrations, runMigrations } from '../lib/run-migrations.mjs';
import { resetToErpOnly } from '../lib/test-database.mjs';

const sql = postgres({ ...testDatabaseOptions(process.env.TMS_TEST_DATABASE_URL), max: 1, prepare: false, onnotice: () => undefined });
try {
  await resetToErpOnly(sql);
  await runMigrations(sql, readMigrations('migrations'));
  await sql.unsafe("ALTER ROLE tms_app PASSWORD 'local-test-only'");
} finally {
  await sql.end();
}
