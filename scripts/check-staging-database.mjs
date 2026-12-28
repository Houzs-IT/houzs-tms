import { isPoolerOf } from './lib/database-address.mjs';

const { MIGRATION_DATABASE_URL: address = '', STAGING_DATABASE_PROJECT: project = '' } = process.env;

if (!isPoolerOf(address, project)) {
  console.error('::error::MIGRATION_DATABASE_URL must be the pooler address of the staging database (postgres.<project> at ...pooler.supabase.com). Nothing was changed.');
  process.exitCode = 1;
}
