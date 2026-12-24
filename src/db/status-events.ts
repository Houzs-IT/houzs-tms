import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { CourierStatus, type CourierCode, type FoundStatus } from '../courier/courier';
import type { CompanyDatabase } from './client';
import { deliveryOrders, statusEvents, type EventSource } from './schema';

export type StatusEventRow = typeof statusEvents.$inferSelect;

/** Saves the statuses the courier gave a parcel. One that is saved already is left as it is, and one without a time is not saved. `needsErp` is about the ERP only: their alerts and messages stay open. */
export async function saveStatusEvents(
  db: CompanyDatabase,
  companyId: number,
  parcel: { doId: string; courier: CourierCode; trackingNo: string; history: FoundStatus[]; needsErp: boolean; source: EventSource },
): Promise<void> {
  const { doId, courier, trackingNo, history, needsErp, source } = parcel;
  const now = new Date();
  const eventOf = ({ statusCode, status, raw }: FoundStatus, occurredAt: Date) => ({
    deliveryOrderId: doId,
    courier,
    trackingNo,
    statusCode,
    status,
    occurredAt,
    receivedAt: now,
    source,
    raw: raw ?? {},
    processedAt: needsErp ? null : now,
  });
  const events = history.flatMap((update) => (update.occurredAt === null ? [] : [eventOf(update, update.occurredAt)]));
  if (events.length === 0) return;
  await db
    .insert(statusEvents)
    .values(events.map((event) => ({ ...event, companyId })))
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

/**
 * Shows the parcel's latest courier status on its DO, by the courier's own times. An older one never replaces a newer one (D5).
 * CANCELLED always counts. BOOKED without a code is ours, so any courier status replaces it. A status without a time replaces only BOOKED, or another one without a time.
 */
export async function saveLatestStatus(
  db: CompanyDatabase,
  companyId: number,
  doId: string,
  latest: { status: NonNullable<typeof deliveryOrders.$inferSelect.courierStatus>; statusCode: string | null; statusAt: Date | null },
): Promise<void> {
  const isBooked = eq(deliveryOrders.courierStatus, CourierStatus.BOOKED);
  const isOurs = and(isNull(deliveryOrders.courierStatusCode), isBooked);
  const isAfterBooked = latest.status === CourierStatus.BOOKED ? undefined : isBooked;
  const isNotNewer = or(isNull(deliveryOrders.courierStatusAt), isOurs, latest.statusAt === null ? isAfterBooked : lte(deliveryOrders.courierStatusAt, latest.statusAt));
  await db
    .update(deliveryOrders)
    .set({ courierStatus: latest.status, courierStatusCode: latest.statusCode, courierStatusAt: latest.statusAt })
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.id, doId), latest.status === CourierStatus.CANCELLED ? undefined : isNotNewer))
    .prepare('save_latest_status')
    .execute();
}
