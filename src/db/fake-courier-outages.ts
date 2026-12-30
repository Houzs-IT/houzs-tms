import { and, eq, sql } from 'drizzle-orm';
import { CourierCode } from '../courier/courier';
import type { CompanyDatabase } from './client';
import { forgetOutage } from './courier-outages';
import { courierOutages, fakeCourierOutages } from './schema';

/** Whether a tester has made the fake courier give no answer now (D24). */
export async function isFakeCourierDown(db: CompanyDatabase, companyId: number): Promise<boolean> {
  const rows = await db
    .select({ until: fakeCourierOutages.until })
    .from(fakeCourierOutages)
    .where(and(eq(fakeCourierOutages.companyId, companyId), sql`${fakeCourierOutages.until} > now()`))
    .prepare('fake_courier_down')
    .execute();
  return rows.length > 0;
}

/** Makes the fake courier give no answer for one hour from now, and counts it as silent for a day already, so nobody has to wait for the button of D19. Gives until when. */
export async function startFakeOutage(db: CompanyDatabase, companyId: number): Promise<Date> {
  const until = sql`now() + interval '1 hour'`;
  const [saved] = await db
    .insert(fakeCourierOutages)
    .values({ companyId, until })
    .onConflictDoUpdate({ target: fakeCourierOutages.companyId, set: { until } })
    .returning({ until: fakeCourierOutages.until })
    .prepare('start_fake_outage')
    .execute();
  if (saved === undefined) throw new Error('the outage was not saved');
  const dayAgo = sql`now() - interval '1 day'`;
  await db
    .insert(courierOutages)
    .values({ companyId, courier: CourierCode.FAKE, noAnswerSince: dayAgo })
    .onConflictDoUpdate({ target: [courierOutages.companyId, courierOutages.courier], set: { noAnswerSince: sql`least(${courierOutages.noAnswerSince}, ${dayAgo})` } })
    .prepare('fake_courier_silent_for_a_day')
    .execute();
  return saved.until;
}

/** Lets the fake courier answer again, and forgets its silence. */
export async function endFakeOutage(db: CompanyDatabase, companyId: number): Promise<void> {
  await db.delete(fakeCourierOutages).where(eq(fakeCourierOutages.companyId, companyId)).prepare('end_fake_outage').execute();
  await forgetOutage(db, companyId, CourierCode.FAKE);
}
