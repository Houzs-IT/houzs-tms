import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { CourierCode, StatusUpdate } from '../courier/courier';
import type { CompanyDatabase } from './client';
import { EventSource, deliveryOrders, statusEvents } from './schema';

/** Saves the statuses the courier gave a parcel. One that is saved already is left as it is. */
export async function saveStatusEvents(
  db: CompanyDatabase,
  companyId: number,
  parcel: { doId: string; courier: CourierCode; trackingNo: string; history: StatusUpdate[]; needsErp: boolean },
): Promise<void> {
  const { doId, courier, trackingNo, history, needsErp } = parcel;
  if (history.length === 0) return;
  const now = new Date();
  const eventOf = ({ statusCode, status, occurredAt, raw }: StatusUpdate) => ({
    deliveryOrderId: doId,
    courier,
    trackingNo,
    statusCode,
    status,
    occurredAt,
    receivedAt: now,
    source: EventSource.MANUAL,
    raw: raw ?? {},
    processedAt: needsErp ? null : now,
  });
  await db
    .insert(statusEvents)
    .values(history.map((update) => ({ ...eventOf(update), companyId })))
    .onConflictDoNothing()
    .prepare('save_status_events')
    .execute();
}

/** Every status of these DOs, oldest first. */
export function findStatusEvents(db: CompanyDatabase, companyId: number, doIds: string[]): Promise<(typeof statusEvents.$inferSelect)[]> {
  return db
    .select()
    .from(statusEvents)
    .where(and(eq(statusEvents.companyId, companyId), inArray(statusEvents.deliveryOrderId, doIds)))
    .orderBy(asc(statusEvents.occurredAt))
    .prepare('status_events_of_dos')
    .execute();
}

/** Marks that the ERP has everything these statuses mean. */
export async function markEventsProcessed(db: CompanyDatabase, companyId: number, doId: string): Promise<void> {
  await db
    .update(statusEvents)
    .set({ processedAt: sql`now()` })
    .where(and(eq(statusEvents.companyId, companyId), eq(statusEvents.deliveryOrderId, doId), isNull(statusEvents.processedAt)))
    .prepare('mark_events_processed')
    .execute();
}

/** Shows the parcel's latest courier status on its DO. */
export async function saveLatestStatus(
  db: CompanyDatabase,
  companyId: number,
  doId: string,
  latest: { status: NonNullable<typeof deliveryOrders.$inferSelect.courierStatus>; statusCode: string | null; statusAt: Date },
): Promise<void> {
  await db
    .update(deliveryOrders)
    .set({ courierStatus: latest.status, courierStatusCode: latest.statusCode, courierStatusAt: latest.statusAt })
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.id, doId)))
    .prepare('save_latest_status')
    .execute();
}
