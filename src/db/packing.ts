import { and, asc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { CourierStatus, ProblemStatus } from '../courier/courier';
import { codesOfProblem } from '../courier/status-label';
import type { CompanyDatabase } from './client';
import type { DeliveryOrderRow } from './courier-orders';
import { companyParcels, type ParcelRow } from './parcels';
import { DeliveryType, DoStatus, deliveryOrders, scanLog } from './schema';

/** The parcel with this tracking number, or null when the company has none. */
export async function findParcelByTrackingNo(db: CompanyDatabase, companyId: number, trackingNo: string): Promise<ParcelRow | null> {
  const parcels = companyParcels(db, companyId);
  const [row] = await db.select().from(parcels).where(eq(parcels.trackingNo, trackingNo)).limit(1).prepare('parcel_by_tracking_no').execute();
  return row ?? null;
}

/**
 * The parcels whose DO shows that they wait for the courier, the earliest pickup first, whatever day that is.
 * One that is cancelled, or that staff asked to cancel, is left out. `warehouseId` is null for every warehouse.
 */
export function findWaitingParcels(db: CompanyDatabase, companyId: number, warehouseId: string | null): Promise<ParcelRow[]> {
  const parcels = companyParcels(db, companyId);
  const pickupFailed = codesOfProblem(ProblemStatus.PICKUP_FAILED).map(({ courier, statusCodes }) => and(eq(parcels.courier, courier), inArray(parcels.courierStatusCode, statusCodes)));
  return db
    .select()
    .from(parcels)
    .where(
      and(
        isNotNull(parcels.trackingNo),
        ne(parcels.doStatus, DoStatus.CANCELLED),
        isNull(parcels.cancelReason),
        or(inArray(parcels.courierStatus, [CourierStatus.BOOKED, CourierStatus.PACKED]), and(eq(parcels.courierStatus, CourierStatus.PROBLEM), or(...pickupFailed))),
        warehouseId === null ? undefined : eq(parcels.warehouseId, warehouseId),
      ),
    )
    .orderBy(asc(parcels.pickupSlotStart), asc(parcels.doNumber))
    .prepare('waiting_parcels')
    .execute();
}

/** Locks one DO until the transaction ends, so that two scans or a cancel never decide on an old row. Null when it is gone. */
export async function lockParcel(db: CompanyDatabase, companyId: number, doId: string): Promise<DeliveryOrderRow | null> {
  const [row] = await db
    .select()
    .from(deliveryOrders)
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.deliveryType, DeliveryType.POSTAGE), eq(deliveryOrders.id, doId)))
    .for('update')
    .prepare('lock_parcel')
    .execute();
  return row ?? null;
}

/** Saves who packed a parcel, and when. The DO shows PACKED, unless it shows a failed pickup, which stays red. The courier's code and time stay as they are. */
export async function savePacked(db: CompanyDatabase, companyId: number, { doId, packedBy, packedAt }: { doId: string; packedBy: number; packedAt: Date }): Promise<void> {
  await db
    .update(deliveryOrders)
    .set({ packedBy, packedAt, courierStatus: sql`CASE WHEN ${deliveryOrders.courierStatus} = ${CourierStatus.BOOKED} THEN ${CourierStatus.PACKED} ELSE ${deliveryOrders.courierStatus} END::tms.courier_status` })
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.id, doId)))
    .prepare('save_packed')
    .execute();
}

/** Records one scan. */
export async function saveScan(db: CompanyDatabase, companyId: number, { doId, warehouseId, scannedBy }: { doId: string; warehouseId: string; scannedBy: number }): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(scanLog).values({ id, companyId, deliveryOrderId: doId, warehouseId, scannedBy }).prepare('save_scan').execute();
  return id;
}
