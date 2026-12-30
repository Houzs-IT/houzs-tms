import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { isCollected } from '../courier/status-label';
import type { CompanyDatabase } from './client';
import { DeliveryType, deliveryOrders } from './schema';
import { MARKED_BY_STAFF, findStatusEvents, type StatusEventRow } from './status-events';

const PARCEL = {
  id: deliveryOrders.id,
  courier: deliveryOrders.courier,
  trackingNo: deliveryOrders.trackingNo,
  trackingUrl: deliveryOrders.trackingUrl,
  courierStatus: deliveryOrders.courierStatus,
  courierStatusCode: deliveryOrders.courierStatusCode,
  courierStatusAt: deliveryOrders.courierStatusAt,
  packedAt: deliveryOrders.packedAt,
  bookedAt: deliveryOrders.bookedAt,
  etaFrom: deliveryOrders.etaFrom,
  etaTo: deliveryOrders.etaTo,
};

const isMark = ({ statusCode }: StatusEventRow) => statusCode === MARKED_BY_STAFF;

function withoutOldMark(steps: StatusEventRow[]): StatusEventRow[] {
  const isKnownFromCourier = steps.some((step) => !isMark(step) && isCollected(step.courier, step.status, step.statusCode));
  return isKnownFromCourier ? steps.filter((step) => !isMark(step)) : steps;
}

/** A DO that has a courier order, with the steps of that order, oldest first. A pickup that staff marked is a step until the courier says itself that it has the parcel (D19). It holds nothing about the customer. */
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
    steps: withoutOldMark(events.filter(({ deliveryOrderId, courier, trackingNo }) => deliveryOrderId === parcel.id && courier === parcel.courier && trackingNo === parcel.trackingNo)),
  }));
}
