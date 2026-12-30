import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { CourierCode, StatusPush } from '../courier/courier';
import type { CompanyDatabase } from './client';
import { courierPushes } from './schema';

export type CourierPushRow = typeof courierPushes.$inferSelect;

/** Saves a message of the courier's webhook, with the exact body, before anything is done with it (D24). Gives its id. */
export async function saveCourierPush(db: CompanyDatabase, companyId: number, { courier, push, raw }: { courier: CourierCode; push: StatusPush; raw: unknown }): Promise<string> {
  const { orderRef, trackingNo, update, expected, trackingUrl, actualFee } = push;
  const id = crypto.randomUUID();
  await db
    .insert(courierPushes)
    .values({
      id,
      companyId,
      courier,
      orderRef,
      trackingNo,
      statusCode: update?.statusCode ?? null,
      status: update?.status ?? null,
      occurredAt: update?.occurredAt ?? null,
      etaFrom: expected?.from ?? null,
      etaTo: expected?.to ?? null,
      trackingUrl,
      feeActualSen: actualFee?.feeSen ?? null,
      billedWeightG: actualFee?.billedWeightG ?? null,
      raw,
    })
    .prepare('save_courier_push')
    .execute();
  return id;
}

/** The message, or null when it was worked on already. */
export async function findOpenPush(db: CompanyDatabase, companyId: number, pushId: string): Promise<CourierPushRow | null> {
  const [row] = await db
    .select()
    .from(courierPushes)
    .where(and(eq(courierPushes.companyId, companyId), eq(courierPushes.id, pushId), isNull(courierPushes.processedAt)))
    .prepare('open_push')
    .execute();
  return row ?? null;
}

/** The messages the queue has not finished within 15 minutes, oldest first (D19). */
export async function findLeftPushIds(db: CompanyDatabase, companyId: number): Promise<string[]> {
  const rows = await db
    .select({ id: courierPushes.id })
    .from(courierPushes)
    .where(and(eq(courierPushes.companyId, companyId), isNull(courierPushes.processedAt), sql`${courierPushes.receivedAt} < now() - interval '15 minutes'`))
    .orderBy(asc(courierPushes.receivedAt))
    .prepare('left_pushes')
    .execute();
  return rows.map(({ id }) => id);
}

/** Marks that the message was worked on. */
export async function markPushProcessed(db: CompanyDatabase, companyId: number, pushId: string): Promise<void> {
  await db
    .update(courierPushes)
    .set({ processedAt: sql`now()` })
    .where(and(eq(courierPushes.companyId, companyId), eq(courierPushes.id, pushId)))
    .prepare('mark_push_processed')
    .execute();
}
