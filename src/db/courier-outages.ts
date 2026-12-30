import { and, eq, notInArray, sql } from 'drizzle-orm';
import type { CourierCode } from '../courier/courier';
import type { CompanyDatabase } from './client';
import { courierOutages } from './schema';

/** Remembers since when this courier gives no answer. The first time counts, until it answers (D19). */
export async function saveNoAnswer(db: CompanyDatabase, companyId: number, courier: CourierCode): Promise<void> {
  await db
    .insert(courierOutages)
    .values({ companyId, courier, noAnswerSince: sql`now()` })
    .onConflictDoNothing()
    .prepare('save_no_answer')
    .execute();
}

/** Forgets the silence of a courier that has answered. */
export async function forgetOutage(db: CompanyDatabase, companyId: number, courier: CourierCode): Promise<void> {
  await db
    .delete(courierOutages)
    .where(and(eq(courierOutages.companyId, companyId), eq(courierOutages.courier, courier)))
    .prepare('forget_outage')
    .execute();
}

/** Forgets the silence of every courier but these. One that is not asked any more is not known to be silent. */
export async function forgetOtherOutages(db: CompanyDatabase, companyId: number, asked: CourierCode[]): Promise<void> {
  await db
    .delete(courierOutages)
    .where(and(eq(courierOutages.companyId, companyId), asked.length === 0 ? undefined : notInArray(courierOutages.courier, asked)))
    .prepare('forget_other_outages')
    .execute();
}

/** The couriers that have given no answer for a day in a row. */
export async function findSilentCouriers(db: CompanyDatabase, companyId: number): Promise<ReadonlySet<CourierCode>> {
  const rows = await db
    .select({ courier: courierOutages.courier })
    .from(courierOutages)
    .where(and(eq(courierOutages.companyId, companyId), sql`${courierOutages.noAnswerSince} <= now() - interval '1 day'`))
    .prepare('silent_couriers')
    .execute();
  return new Set(rows.map(({ courier }) => courier));
}
