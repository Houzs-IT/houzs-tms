import { onMigrationDatabase } from './lib/migration-database.mjs';
import { readMigrations, runMigrations } from './lib/run-migrations.mjs';

await onMigrationDatabase(async (sql) => {
  const applied = await runMigrations(sql, readMigrations('migrations'));
  console.log(applied.length === 0 ? 'Nothing to run.' : `Ran ${applied.length}:\n${applied.join('\n')}`);
});
