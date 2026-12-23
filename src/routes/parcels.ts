import { Hono } from 'hono';
import { CourierNeed } from '../auth/access';
import { requireCourierAccess, type AuthBindings, type AuthVariables } from '../auth/middleware';
import { CourierStatus } from '../courier/courier';
import { statusLabel } from '../courier/status-label';
import { inCompany, type DatabaseBindings } from '../db/client';
import { SALES_ORDERS_PER_PAGE, findParcels, type ParcelRow } from '../db/parcels';
import { DoStatus } from '../db/schema';
import { ApiErrorCode } from './errors';
import { readParcelQuery } from './parcel-query';

function labelFor({ doStatus, courier, courierStatus, courierStatusCode }: ParcelRow): string | null {
  const status = courierStatus ?? (doStatus === DoStatus.CANCELLED ? CourierStatus.CANCELLED : null);
  return status === null ? null : statusLabel(courier, status, courierStatusCode);
}

function needsAttention({ doStatus, courierStatus, lastErrorKind }: ParcelRow): boolean {
  if (doStatus === DoStatus.CANCELLED) return courierStatus !== null && courierStatus !== CourierStatus.CANCELLED;
  return courierStatus === CourierStatus.PROBLEM || lastErrorKind !== null;
}

function parcelJson(row: ParcelRow) {
  return {
    doId: row.id,
    doNumber: row.doNumber,
    doStatus: row.doStatus,
    parcelNo: row.parcelNo,
    parcelCount: row.parcelCount,
    customerName: row.customerName,
    state: row.state,
    postcode: row.postcode,
    courier: row.courier,
    trackingNo: row.trackingNo,
    status: row.courierStatus,
    statusLabel: labelFor(row),
    statusAt: row.courierStatusAt,
    needsAttention: needsAttention(row),
    bookedAt: row.bookedAt,
    pickupSlot: row.pickupSlotStart === null || row.pickupSlotEnd === null ? null : { start: row.pickupSlotStart, end: row.pickupSlotEnd },
    weightG: row.weightG,
    billedWeightG: row.billedWeightG,
    feeEstimateSen: row.feeEstimateSen,
    feeActualSen: row.feeActualSen,
    lastError: row.lastErrorKind === null ? null : { kind: row.lastErrorKind, message: row.lastErrorMessage ?? '' },
  };
}

function groupedBySalesOrder(rows: ParcelRow[]) {
  const groups = new Map<string, { soNumber: string | null; parcels: ReturnType<typeof parcelJson>[] }>();
  for (const row of rows) {
    const group = groups.get(row.groupNumber);
    if (group === undefined) groups.set(row.groupNumber, { soNumber: row.soNumber, parcels: [parcelJson(row)] });
    else group.parcels.push(parcelJson(row));
  }
  return [...groups.values()];
}

export const parcelRoutes = new Hono<{ Bindings: AuthBindings & DatabaseBindings; Variables: AuthVariables }>();

parcelRoutes.get('/', requireCourierAccess(CourierNeed.VIEW), async (c) => {
  const reading = readParcelQuery(new URL(c.req.url).searchParams);
  if ('problem' in reading) return c.json({ error: ApiErrorCode.INVALID_QUERY, message: reading.problem }, 400);
  const database = c.env.HYPERDRIVE;
  if (database === undefined) {
    return c.json({ error: ApiErrorCode.DATABASE_NOT_CONFIGURED, message: 'Courier is not available yet, please contact IT.' }, 503);
  }
  const companyId = c.get('companyId');
  const { rows, totalSalesOrders } = await inCompany(database.connectionString, companyId, (db) => findParcels(db, companyId, reading.query));
  return c.json({ salesOrders: groupedBySalesOrder(rows), page: reading.query.page, pageSize: SALES_ORDERS_PER_PAGE, totalSalesOrders });
});
