import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { CourierStatus, type CourierCode, type StatusUpdate } from '../courier/courier';
import type { CompanyDatabase } from './client';
import { EventSource, deliveryOrders, statusEvents } from './schema';

export type StatusEventRow = typeof statusEvents.$inferSelect;

/** Saves the statuses the courier gave a parcel. One that is saved already is left as it is. `needsErp` is about the ERP only: their alerts and messages stay open. */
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
export function findStatusEvents(db: CompanyDatabase, companyId: number, doIds: string[]): Promise<StatusEventRow[]> {
  return db
    .select()
    .from(statusEvents)
    .where(and(eq(statusEvents.companyId, companyId), inArray(statusEvents.deliveryOrderId, doIds)))
    .orderBy(asc(statusEvents.occurredAt))
    .prepare('status_events_of_dos')
    .execute();
}

/** Marks that the ERP has everything these statuses mean. One that came later stays open. */
export async function markEventsProcessed(db: CompanyDatabase, companyId: number, eventIds: string[]): Promise<void> {
  await db
    .update(statusEvents)
    .set({ processedAt: sql`now()` })
    .where(and(eq(statusEvents.companyId, companyId), inArray(statusEvents.id, eventIds), isNull(statusEvents.processedAt)))
    .prepare('mark_events_processed')
    .execute();
}

/** Shows the parcel's latest courier status on its DO. An older one never replaces a newer one; BOOKED without a code is ours, so any courier status replaces it. */
export async function saveLatestStatus(
  db: CompanyDatabase,
  companyId: number,
  doId: string,
  latest: { status: NonNullable<typeof deliveryOrders.$inferSelect.courierStatus>; statusCode: string | null; statusAt: Date },
): Promise<void> {
  const isOurs = and(isNull(deliveryOrders.courierStatusCode), eq(deliveryOrders.courierStatus, CourierStatus.BOOKED));
  const isNotNewer = or(isNull(deliveryOrders.courierStatusAt), isOurs, lte(deliveryOrders.courierStatusAt, latest.statusAt));
  await db
    .update(deliveryOrders)
    .set({ courierStatus: latest.status, courierStatusCode: latest.statusCode, courierStatusAt: latest.statusAt })
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.id, doId), isNotNewer))
    .prepare('save_latest_status')
    .execute();
}
