import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import type { CompanyDatabase } from './client';
import { DeliveryType, deliveryOrders } from './schema';
import { findStatusEvents, type StatusEventRow } from './status-events';

const PARCEL = {
  id: deliveryOrders.id,
  courier: deliveryOrders.courier,
  trackingNo: deliveryOrders.trackingNo,
  courierStatus: deliveryOrders.courierStatus,
  courierStatusCode: deliveryOrders.courierStatusCode,
  courierStatusAt: deliveryOrders.courierStatusAt,
  packedAt: deliveryOrders.packedAt,
  bookedAt: deliveryOrders.bookedAt,
  etaFrom: deliveryOrders.etaFrom,
  etaTo: deliveryOrders.etaTo,
};

/** A DO that has a courier order, with the steps of that order, oldest first. It holds nothing about the customer. */
export type ParcelWithSteps = Pick<typeof deliveryOrders.$inferSelect, keyof typeof PARCEL> & { steps: StatusEventRow[] };

/** The DOs among these that have a tracking number. Any other id is left out. */
export async function findParcelsWithSteps(db: CompanyDatabase, companyId: number, doIds: string[]): Promise<ParcelWithSteps[]> {
  const parcels = await db
    .select(PARCEL)
    .from(deliveryOrders)
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.deliveryType, DeliveryType.POSTAGE), inArray(deliveryOrders.id, doIds), isNotNull(deliveryOrders.trackingNo)))
    .prepare('parcels_with_steps')
    .execute();
  if (parcels.length === 0) return [];
  const events = await findStatusEvents(
    db,
    companyId,
    parcels.map(({ id }) => id),
  );
  return parcels.map((parcel) => ({
    ...parcel,
    steps: events.filter(({ deliveryOrderId, courier, trackingNo }) => deliveryOrderId === parcel.id && courier === parcel.courier && trackingNo === parcel.trackingNo),
  }));
}
