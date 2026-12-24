import { countPoolerBytes } from '@houzs-it/egress-tracking';
import { sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

export interface DatabaseBindings {
  HYPERDRIVE: { connectionString: string } | undefined;
}

/** A database that sees one company's rows only. */
export type CompanyDatabase = Parameters<Parameters<PostgresJsDatabase['transaction']>[0]>[0];

/** Runs work for one company, each in its own transaction, one after another on one connection. */
export type InCompany = <T>(work: (db: CompanyDatabase) => Promise<T>) => Promise<T>;

/**
 * The only way to the database: every piece of work is one transaction in which Postgres lets `tms_app` see and write this company's rows only (D13).
 * Run each query with `.prepare(name).execute()`: Hyperdrive can hang on unprepared ones, and it closes the connection when the request ends.
 */
export function companyDatabase(connectionString: string, companyId: number): InCompany {
  const db = drizzle(countPoolerBytes(postgres(connectionString, { max: 1, fetch_types: false })));
  return (work) =>
    db.transaction(async (tx) => {
      await tx
        .select({ company: sql`set_config('tms.company_id', ${String(companyId)}, true)` })
        .from(sql`(SELECT 1) AS one`)
        .prepare('set_company')
        .execute();
      return work(tx);
    });
}

/** One piece of work on its own connection. A request with several uses `companyDatabase`. */
export function inCompany<T>(connectionString: string, companyId: number, work: (db: CompanyDatabase) => Promise<T>): Promise<T> {
  return companyDatabase(connectionString, companyId)(work);
}
