const ADDRESS = /^postgres(?:ql)?:\/\/([^\s:@/?#]+):([^\s@/?#]+)@([^\s:@/?#,]+)(?::(\d{1,5}))?\/([^\s@/?#]+)(?:\?[^\s@#]*)?$/;
const LOOPBACK = new Set(['localhost', '127.0.0.1']);
const SUPABASE_POOLER = '.pooler.supabase.com';
const TEST_HOST = '127.0.0.1';
const TEST_DATABASE = 'houzs_tms_test';

function decoded(parts) {
  try {
    return parts.map((part) => decodeURIComponent(part));
  } catch {
    return null;
  }
}

/**
 * Reads a Postgres address into the options of the `postgres` client, or null if any part is unclear.
 * The client gets these parts and never the address, so it cannot read another host, or an sslmode, out of it.
 * TLS follows the ERP's pg-ssl-mode.mjs: always required, except for the two loopback names.
 */
export function databaseOptions(address) {
  const match = ADDRESS.exec(address);
  if (match === null) return null;
  const [, rawUsername, rawPassword, host, port, rawDatabase] = match;
  const texts = decoded([rawUsername, rawPassword, rawDatabase]);
  if (texts === null) return null;
  const [username, password, database] = texts;
  return { host, port: Number(port ?? 5432), username, password, database, ssl: LOOPBACK.has(host) ? false : 'require' };
}

/** Whether the address is the Supabase pooler of this project. Only what the client connects with counts, never the password or what comes after `?`. */
export function isPoolerOf(address, project) {
  const options = databaseOptions(address);
  if (options === null || project === '') return false;
  return options.host.endsWith(SUPABASE_POOLER) && options.username.split('.').slice(1).join('.') === project;
}

/** The options for the database tests, which drop whole schemas: only their own database is accepted. */
export function testDatabaseOptions(address) {
  const options = databaseOptions(address);
  if (options?.host !== TEST_HOST || options.database !== TEST_DATABASE) {
    throw new Error(`Run this through npm run test:db. It only runs on its own database, ${TEST_DATABASE} on ${TEST_HOST}.`);
  }
  return options;
}
