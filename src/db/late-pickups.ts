import { and, eq, isNull, ne, notExists, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { CourierStatus, type CourierCode } from '../courier/courier';
import type { CompanyDatabase } from './client';
import { DeliveryType, DoStatus, deliveryOrders, pickupReminders } from './schema';

type PickupColumns = Record<'courierStatus' | 'doStatus' | 'cancelReason' | 'packedAt' | 'pickupSlotEnd', AnyColumn>;

/** Whether a packed parcel still waits a day after its pickup time ended, or a day after it was packed when that is later (D19). A DO without a pickup time counts from the packing. */
export const isPickupLate = ({ courierStatus, doStatus, cancelReason, packedAt, pickupSlotEnd }: PickupColumns): SQL | undefined =>
  and(eq(courierStatus, CourierStatus.PACKED), ne(doStatus, DoStatus.CANCELLED), isNull(cancelReason), sql`greatest(${packedAt}, ${pickupSlotEnd}) <= now() - interval '1 day'`);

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
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.deliveryType, DeliveryType.POSTAGE), isPickupLate(deliveryOrders), notExists(rung)))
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
