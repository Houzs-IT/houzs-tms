import { onMigrationDatabase } from './lib/migration-database.mjs';
import { readMigrations, ReversalRefused, reverseNewestMigration } from './lib/run-migrations.mjs';

await onMigrationDatabase(async (sql) => {
  const name = process.argv[2];
  try {
    await reverseNewestMigration(sql, readMigrations('migrations'), name);
    console.log(`Reversed ${name}`);
  } catch (error) {
    if (!(error instanceof ReversalRefused)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
});
