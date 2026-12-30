import { and, asc, eq, exists, gte, inArray, isNull, lte, notInArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { CourierStatus, type CourierCode, type ExpectedDelivery, type FoundStatus } from '../courier/courier';
import type { CompanyDatabase } from './client';
import { deliveryOrders, statusEvents, type EventSource } from './schema';

/** The status code of a pickup that a person marked while the courier gave no answer (D19). */
export const MARKED_BY_STAFF = 'MARKED_BY_STAFF';

export type StatusEventRow = typeof statusEvents.$inferSelect;

async function hasStatusSince(db: CompanyDatabase, companyId: number, { courier, trackingNo, statusCode, since }: { courier: CourierCode; trackingNo: string; statusCode: string; since: Date }): Promise<boolean> {
  const [saved] = await db
    .select({ id: statusEvents.id })
    .from(statusEvents)
    .where(and(eq(statusEvents.companyId, companyId), eq(statusEvents.courier, courier), eq(statusEvents.trackingNo, trackingNo), eq(statusEvents.statusCode, statusCode), gte(statusEvents.occurredAt, since)))
    .limit(1)
    .prepare('status_since')
    .execute();
  return saved !== undefined;
}

interface StatusesOfParcel {
  doId: string;
  courier: CourierCode;
  trackingNo: string;
  history: FoundStatus[];
  needsErp: (status: FoundStatus) => boolean;
  source: EventSource;
}

async function saveNewMeanings(db: CompanyDatabase, companyId: number, { courier, trackingNo, history, needsErp }: StatusesOfParcel): Promise<void> {
  const isWithoutMeaning = and(eq(statusEvents.courier, courier), eq(statusEvents.trackingNo, trackingNo), isNull(statusEvents.status));
  const codes = await db
    .selectDistinct({ statusCode: statusEvents.statusCode })
    .from(statusEvents)
    .where(and(eq(statusEvents.companyId, companyId), isWithoutMeaning))
    .prepare('codes_without_meaning')
    .execute();
  for (const { statusCode } of codes) {
    const known = history.find((update) => update.statusCode === statusCode && update.status !== null);
    if (known === undefined) continue;
    await db
      .update(statusEvents)
      .set({ status: known.status, processedAt: needsErp(known) ? null : sql`now()`, notifiedAt: null })
      .where(and(eq(statusEvents.companyId, companyId), isWithoutMeaning, eq(statusEvents.statusCode, statusCode)))
      .prepare('save_new_meaning')
      .execute();
  }
}

/**
 * Saves the statuses the courier gave a parcel. One that is saved already is left as it is, and one without a time is not saved. `needsErp` is about the ERP only: their alerts and messages stay open.
 * One that was saved while nobody knew its code gets its meaning as soon as the courier gives the code again, and is open again for the ERP and the bell (D5).
 * One whose time is not exact is left out when the same code is saved at that time or later, because it is the same step.
 */
export async function saveStatusEvents(
  db: CompanyDatabase,
  companyId: number,
  parcel: StatusesOfParcel,
): Promise<void> {
  const { doId, courier, trackingNo, history, needsErp, source } = parcel;
  await saveNewMeanings(db, companyId, parcel);
  const now = new Date();
  const eventOf = (update: FoundStatus, occurredAt: Date) => ({
    deliveryOrderId: doId,
    courier,
    trackingNo,
    statusCode: update.statusCode,
    status: update.status,
    occurredAt,
    receivedAt: now,
    source,
    raw: update.raw ?? {},
    processedAt: needsErp(update) ? null : now,
  });
  const events: ReturnType<typeof eventOf>[] = [];
  for (const update of history) {
    const { statusCode, occurredAt, isTimeExact } = update;
    // shortcut: a step saved with a time that is not exact stays beside the exact one that comes later, mark such steps when SPX is seen to do this
    if (occurredAt !== null && (isTimeExact || !(await hasStatusSince(db, companyId, { courier, trackingNo, statusCode, since: occurredAt })))) events.push(eventOf(update, occurredAt));
  }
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
 * PACKED is our word for BOOKED after the AWB scan, so it is replaced by the same statuses, and BOOKED from the courier never hides it.
 * A pickup that a person marked is replaced by a status that shows the courier has the parcel (`hasParcel`), whatever its time. BOOKED never replaces it, and another status only when it is newer: the courier may not know of the pickup yet (D19).
 * False when the DO keeps the status it has.
 */
export async function saveLatestStatus(
  db: CompanyDatabase,
  companyId: number,
  doId: string,
  latest: { status: CourierStatus; statusCode: string | null; statusAt: Date | null; hasParcel: boolean },
): Promise<boolean> {
  const isBooked = inArray(deliveryOrders.courierStatus, [CourierStatus.BOOKED, CourierStatus.PACKED]);
  const isOurs = and(isNull(deliveryOrders.courierStatusCode), isBooked);
  const isAfterBooked = latest.status === CourierStatus.BOOKED ? undefined : isBooked;
  const isNotNewer = or(isNull(deliveryOrders.courierStatusAt), isOurs, latest.statusAt === null ? isAfterBooked : lte(deliveryOrders.courierStatusAt, latest.statusAt));
  const isMarked = eq(deliveryOrders.courierStatusCode, MARKED_BY_STAFF);
  const isNews = latest.status === CourierStatus.BOOKED ? and(isNotNewer, sql`(${isMarked}) IS NOT TRUE`) : or(isNotNewer, latest.hasParcel ? isMarked : undefined);
  const courierStatus = latest.status === CourierStatus.BOOKED ? sql`CASE WHEN ${deliveryOrders.packedAt} IS NULL THEN ${CourierStatus.BOOKED} ELSE ${CourierStatus.PACKED} END::tms.courier_status` : latest.status;
  const shown = await db
    .update(deliveryOrders)
    .set({ courierStatus, courierStatusCode: latest.statusCode, courierStatusAt: latest.statusAt })
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.id, doId), latest.status === CourierStatus.CANCELLED ? undefined : isNews))
    .returning({ id: deliveryOrders.id })
    .prepare('save_latest_status')
    .execute();
  return shown.length > 0;
}

/** Shows on the DO when the courier expects to deliver. A message about an older status than the DO has changes nothing, and neither does a courier that does not say. */
export async function saveExpectedDelivery(db: CompanyDatabase, companyId: number, doId: string, { expected, statusAt }: { expected: ExpectedDelivery | null; statusAt: Date | null }): Promise<void> {
  if (expected === null) return;
  const isNotOlder = statusAt === null ? undefined : or(isNull(deliveryOrders.courierStatusAt), lte(deliveryOrders.courierStatusAt, statusAt));
  await db
    .update(deliveryOrders)
    .set({ etaFrom: expected.from, etaTo: expected.to })
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.id, doId), isNotOlder))
    .prepare('save_expected_delivery')
    .execute();
}

/** A status that somebody must hear about: a problem, or a code nobody knows. `isHeard` is true when the bell has rung for it before (D5). IT's bell about a code does not count for staff once the code means a problem. */
export interface StatusToTell {
  id: string;
  doId: string;
  doNumber: string;
  soNumber: string | null;
  courier: CourierCode;
  status: CourierStatus | null;
  statusCode: string;
  occurredAt: Date;
  isHeard: boolean;
}

/** The statuses whose bell has not rung yet, oldest first. `doIds` is null for the whole company. A problem counts once for each DO and code, a code nobody knows once for the company. The problems of a parcel that is delivered or cancelled by now are over. */
export function findStatusesToTell(db: CompanyDatabase, companyId: number, doIds: string[] | null): Promise<StatusToTell[]> {
  const earlier = alias(statusEvents, 'earlier');
  const isAboutTheSame = and(
    eq(earlier.companyId, companyId),
    eq(earlier.courier, statusEvents.courier),
    eq(earlier.statusCode, statusEvents.statusCode),
    sql`${earlier.status} IS NOT DISTINCT FROM ${statusEvents.status}`,
    or(isNull(statusEvents.status), eq(earlier.deliveryOrderId, statusEvents.deliveryOrderId)),
    sql`${earlier.notifiedAt} IS NOT NULL`,
  );
  const heard = db.select({ id: earlier.id }).from(earlier).where(isAboutTheSame);
  return db
    .select({
      id: statusEvents.id,
      doId: deliveryOrders.id,
      doNumber: deliveryOrders.doNumber,
      soNumber: deliveryOrders.soNumber,
      courier: statusEvents.courier,
      status: statusEvents.status,
      statusCode: statusEvents.statusCode,
      occurredAt: statusEvents.occurredAt,
      isHeard: sql<boolean>`${exists(heard)}`,
    })
    .from(statusEvents)
    .innerJoin(deliveryOrders, and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.id, statusEvents.deliveryOrderId)))
    .where(
      and(
        eq(statusEvents.companyId, companyId),
        isNull(statusEvents.notifiedAt),
        or(isNull(statusEvents.status), and(eq(statusEvents.status, CourierStatus.PROBLEM), notInArray(deliveryOrders.courierStatus, [CourierStatus.DELIVERED, CourierStatus.CANCELLED]))),
        doIds === null ? undefined : inArray(statusEvents.deliveryOrderId, doIds),
      ),
    )
    .orderBy(asc(statusEvents.occurredAt))
    .prepare('statuses_to_tell')
    .execute();
}

/** Marks that somebody has the bell of these statuses. */
export async function markEventsNotified(db: CompanyDatabase, companyId: number, eventIds: string[]): Promise<void> {
  await db
    .update(statusEvents)
    .set({ notifiedAt: sql`now()` })
    .where(and(eq(statusEvents.companyId, companyId), inArray(statusEvents.id, eventIds)))
    .prepare('mark_events_notified')
    .execute();
}
