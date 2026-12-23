import { readFileSync } from 'node:fs';

const ERP_STAND_IN = readFileSync('scripts/db/erp-stand-in.sql', 'utf8');

/** Drops everything the tests made and puts back the ERP's tables, without the TMS's. */
export async function resetToErpOnly(sql) {
  await sql.unsafe('DROP SCHEMA IF EXISTS tms CASCADE; DROP SCHEMA IF EXISTS scm CASCADE; DROP ROLE IF EXISTS tms_app;');
  await sql.unsafe(ERP_STAND_IN);
}
