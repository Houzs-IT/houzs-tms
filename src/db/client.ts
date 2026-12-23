import { countPoolerBytes } from '@houzs-it/egress-tracking';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

export interface DatabaseBindings {
  HYPERDRIVE: { connectionString: string } | undefined;
}

/** A connection for one request. Hyperdrive closes it when the request ends. Run each query with `.prepare(name).execute()`: Hyperdrive can hang on unprepared ones. */
export function openDatabase(connectionString: string): PostgresJsDatabase {
  return drizzle(countPoolerBytes(postgres(connectionString, { max: 1, fetch_types: false })));
}
