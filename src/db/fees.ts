import { and, asc, eq, gt, inArray, isNotNull, isNull, notExists, sql, type SQL } from 'drizzle-orm';
import { CourierStatus, type ActualFee, type CourierCode } from '../courier/courier';
import { isCollected } from '../courier/status-label';
import type { CompanyDatabase } from './client';
import type { CourierPushRow } from './courier-pushes';
import { DeliveryType, courierPushes, deliveryOrders, feeChecks } from './schema';

const STOP_ASKING = sql`now() - interval '30 days'`;
const CAN_BE_COLLECTED = [CourierStatus.IN_TRANSIT, CourierStatus.DELIVERING, CourierStatus.DELIVERED, CourierStatus.PROBLEM];

/** A collected parcel whose fee the courier has not said. */
export interface ParcelWithoutFee {
  doId: string;
  courier: CourierCode;
  trackingNo: string;
}

/** A parcel that cost over 20% more than the estimate. */
export interface HighFee {
  doId: string;
  doNumber: string;
  soNumber: string | null;
  courier: CourierCode | null;
  estimateSen: number;
  actualSen: number;
}

const feeColumns = ({ feeSen, billedWeightG }: ActualFee) => ({ feeActualSen: feeSen, ...(billedWeightG === null ? {} : { billedWeightG }) });

const isPostageDo = (doId: string) => and(eq(deliveryOrders.deliveryType, DeliveryType.POSTAGE), eq(deliveryOrders.id, doId));

/** Shows on the DO the fee that a message of the courier gave. An older message never replaces the fee of a newer one, and a fee without a weight keeps the weight that is there (D24). */
export async function saveFeeOfPush(db: CompanyDatabase, companyId: number, doId: string, push: CourierPushRow): Promise<void> {
  const { feeActualSen, billedWeightG, courier, trackingNo, receivedAt } = push;
  if (feeActualSen === null) return;
  const newer = db
    .select({ id: courierPushes.id })
    .from(courierPushes)
    .where(
      and(
        eq(courierPushes.companyId, companyId),
        eq(courierPushes.courier, courier),
        eq(courierPushes.trackingNo, trackingNo),
        isNotNull(courierPushes.feeActualSen),
        isNotNull(courierPushes.processedAt),
        gt(courierPushes.receivedAt, receivedAt),
      ),
    );
  await db
    .update(deliveryOrders)
    .set(feeColumns({ feeSen: feeActualSen, billedWeightG }))
    .where(and(eq(deliveryOrders.companyId, companyId), isPostageDo(doId), notExists(newer)))
    .prepare('save_fee_of_push')
    .execute();
}

/** Shows on the DO the fee the courier gave when it was asked. A message's fee stays, and while a message with a fee waits to be worked on, the DO gets that one. */
export async function saveFoundFee(db: CompanyDatabase, companyId: number, doId: string, fee: ActualFee): Promise<void> {
  const waiting = db
    .select({ id: courierPushes.id })
    .from(courierPushes)
    .where(
      and(
        eq(courierPushes.companyId, companyId),
        eq(courierPushes.courier, deliveryOrders.courier),
        eq(courierPushes.trackingNo, deliveryOrders.trackingNo),
        isNotNull(courierPushes.feeActualSen),
        isNull(courierPushes.processedAt),
      ),
    );
  await db
    .update(deliveryOrders)
    .set(feeColumns(fee))
    .where(and(eq(deliveryOrders.companyId, companyId), isPostageDo(doId), isNull(deliveryOrders.feeActualSen), notExists(waiting)))
    .prepare('save_found_fee')
    .execute();
}

/** The collected parcels without a fee, delivered ones too. One the TMS has asked about for 30 days is left out. */
export async function findParcelsWithoutFee(db: CompanyDatabase, companyId: number): Promise<ParcelWithoutFee[]> {
  const askedLongEnough = db
    .select({ id: feeChecks.deliveryOrderId })
    .from(feeChecks)
    .where(and(eq(feeChecks.companyId, companyId), eq(feeChecks.deliveryOrderId, deliveryOrders.id), sql`${feeChecks.firstAskedAt} <= ${STOP_ASKING}`));
  const rows = await db
    .select({ doId: deliveryOrders.id, courier: deliveryOrders.courier, trackingNo: deliveryOrders.trackingNo, status: deliveryOrders.courierStatus, statusCode: deliveryOrders.courierStatusCode })
    .from(deliveryOrders)
    .where(
      and(
        eq(deliveryOrders.companyId, companyId),
        eq(deliveryOrders.deliveryType, DeliveryType.POSTAGE),
        isNotNull(deliveryOrders.trackingNo),
        isNull(deliveryOrders.feeActualSen),
        inArray(deliveryOrders.courierStatus, CAN_BE_COLLECTED),
        notExists(askedLongEnough),
      ),
    )
    .orderBy(asc(deliveryOrders.id))
    .prepare('parcels_without_fee')
    .execute();
  return rows.flatMap(({ doId, courier, trackingNo, status, statusCode }) => (courier === null || trackingNo === null || !isCollected(courier, status, statusCode) ? [] : [{ doId, courier, trackingNo }]));
}

/** Remembers since when the TMS asks for these fees. The first time counts. */
export async function saveFirstAsked(db: CompanyDatabase, companyId: number, doIds: string[]): Promise<void> {
  await db
    .insert(feeChecks)
    .values(doIds.map((deliveryOrderId) => ({ companyId, deliveryOrderId, firstAskedAt: sql`now()` })))
    .onConflictDoUpdate({ target: [feeChecks.companyId, feeChecks.deliveryOrderId], set: { firstAskedAt: sql`now()` }, setWhere: isNull(feeChecks.firstAskedAt) })
    .prepare('save_first_asked')
    .execute();
}

const isOverEstimate: SQL = sql`${deliveryOrders.feeEstimateSen} > 0 AND ${deliveryOrders.feeActualSen}::bigint * 5 > ${deliveryOrders.feeEstimateSen}::bigint * 6`;

/** The high fees whose bell has not rung yet. `doIds` is null for the whole company. */
export async function findHighFeesToTell(db: CompanyDatabase, companyId: number, doIds: string[] | null): Promise<HighFee[]> {
  const rung = db
    .select({ id: feeChecks.deliveryOrderId })
    .from(feeChecks)
    .where(and(eq(feeChecks.companyId, companyId), eq(feeChecks.deliveryOrderId, deliveryOrders.id), isNotNull(feeChecks.bellRangAt)));
  const { id: doId, doNumber, soNumber, courier, feeEstimateSen, feeActualSen } = deliveryOrders;
  const rows = await db
    .select({ doId, doNumber, soNumber, courier, estimateSen: feeEstimateSen, actualSen: feeActualSen })
    .from(deliveryOrders)
    .where(
      and(
        eq(deliveryOrders.companyId, companyId),
        eq(deliveryOrders.deliveryType, DeliveryType.POSTAGE),
        isOverEstimate,
        notExists(rung),
        doIds === null ? undefined : inArray(deliveryOrders.id, doIds),
      ),
    )
    .prepare('high_fees_to_tell')
    .execute();
  return rows.flatMap(({ estimateSen, actualSen, ...parcel }) => (estimateSen === null || actualSen === null ? [] : [{ ...parcel, estimateSen, actualSen }]));
}

/** Marks that somebody has the bell about this fee. */
export async function markFeeBellRung(db: CompanyDatabase, companyId: number, deliveryOrderId: string): Promise<void> {
  await db
    .insert(feeChecks)
    .values({ companyId, deliveryOrderId, bellRangAt: sql`now()` })
    .onConflictDoUpdate({ target: [feeChecks.companyId, feeChecks.deliveryOrderId], set: { bellRangAt: sql`now()` } })
    .prepare('mark_fee_bell_rung')
    .execute();
}
