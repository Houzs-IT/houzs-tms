import { and, eq, inArray, isNull, ne, notExists, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { CourierStatus, ProblemStatus, type CourierCode } from '../courier/courier';
import { COLLECTED_STATUSES, codesOfProblem } from '../courier/status-label';
import type { CompanyDatabase } from './client';
import { DeliveryType, DoStatus, deliveryOrders, pickupReminders, statusEvents } from './schema';

type PickupColumns = Record<'id' | 'companyId' | 'trackingNo' | 'courierStatus' | 'doStatus' | 'cancelReason' | 'packedAt' | 'pickupSlotEnd', AnyColumn>;

const problemsAfterPickup = Object.values(ProblemStatus)
  .filter((problem) => problem !== ProblemStatus.PICKUP_FAILED)
  .flatMap(codesOfProblem)
  .map(({ courier, statusCodes }) => and(eq(statusEvents.courier, courier), eq(statusEvents.status, CourierStatus.PROBLEM), inArray(statusEvents.statusCode, statusCodes)));

/**
 * Whether a packed parcel still waits a day after its pickup time ended, or a day after it was packed when that is later (D19). A DO without a pickup time counts from the packing.
 * One that the courier has collected, by all its statuses, is not late, also when its DO shows PACKED again (D5).
 */
export function isPickupLate(db: CompanyDatabase, { id, companyId, trackingNo, courierStatus, doStatus, cancelReason, packedAt, pickupSlotEnd }: PickupColumns): SQL | undefined {
  const collected = db
    .select({ id: statusEvents.id })
    .from(statusEvents)
    .where(
      and(
        eq(statusEvents.companyId, companyId),
        eq(statusEvents.deliveryOrderId, id),
        eq(statusEvents.trackingNo, trackingNo),
        or(inArray(statusEvents.status, [...COLLECTED_STATUSES]), ...problemsAfterPickup),
      ),
    );
  return and(
    eq(courierStatus, CourierStatus.PACKED),
    ne(doStatus, DoStatus.CANCELLED),
    isNull(cancelReason),
    sql`greatest(${packedAt}, ${pickupSlotEnd}) <= now() - interval '1 day'`,
    notExists(collected),
  );
}

/** A packed parcel that the courier did not collect in time. */
export interface LatePickup {
  doId: string;
  doNumber: string;
  soNumber: string | null;
  courier: CourierCode | null;
  packedAt: Date | null;
  pickupSlotStart: Date | null;
  pickupSlotEnd: Date | null;
}

/** The late parcels whose bell has not rung yet. */
export function findLatePickupsToTell(db: CompanyDatabase, companyId: number): Promise<LatePickup[]> {
  const rung = db
    .select({ id: pickupReminders.deliveryOrderId })
    .from(pickupReminders)
    .where(and(eq(pickupReminders.companyId, companyId), eq(pickupReminders.deliveryOrderId, deliveryOrders.id)));
  const { id: doId, doNumber, soNumber, courier, packedAt, pickupSlotStart, pickupSlotEnd } = deliveryOrders;
  return db
    .select({ doId, doNumber, soNumber, courier, packedAt, pickupSlotStart, pickupSlotEnd })
    .from(deliveryOrders)
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.deliveryType, DeliveryType.POSTAGE), isPickupLate(db, deliveryOrders), notExists(rung)))
    .prepare('late_pickups_to_tell')
    .execute();
}

/** Marks that somebody has the bell about this parcel. */
export async function markPickupBellRung(db: CompanyDatabase, companyId: number, deliveryOrderId: string): Promise<void> {
  await db
    .insert(pickupReminders)
    .values({ companyId, deliveryOrderId, bellRangAt: sql`now()` })
    .onConflictDoNothing()
    .prepare('mark_pickup_bell_rung')
    .execute();
}
