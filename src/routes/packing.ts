import { Hono } from 'hono';
import { CourierNeed } from '../auth/access';
import { requireCourierAccess } from '../auth/middleware';
import { chunksOf } from '../chunks';
import { shownCourier } from '../courier/company-couriers';
import { parsedJson } from '../courier/json';
import { statusLabel, statusTime } from '../courier/status-label';
import { companyDatabase, inCompany } from '../db/client';
import { findParcelByTrackingNo } from '../db/packing';
import type { ParcelRow } from '../db/parcels';
import { ErpCalls } from '../erp/calls';
import { DOS_PER_CALL, erpClientFrom, type ErpClient, type ErpPackingContents, type ErpWarehouse } from '../erp/client';
import { ScanOutcome, packedElsewhere, scanParcel } from '../packing/scan-parcel';
import { uncollectedParcels } from '../packing/uncollected-parcels';
import type { ConnectedEnv } from './connections';
import { ApiErrorCode, NOT_AVAILABLE } from './errors';
import { readScan, readWarehouse } from './packing-body';

const NOT_OURS = 'This barcode is not one of our parcels. Scan the barcode of the tracking number on the label. Nothing changed.';

async function contentsOf(erp: ErpClient | null, doIds: string[]): Promise<Map<string, ErpPackingContents>> {
  if (erp === null) return new Map();
  const answers = await Promise.all(chunksOf(doIds, DOS_PER_CALL).map((some) => erp.packingContents(some)));
  return new Map(answers.flatMap((answer) => (answer.ok ? [...answer.value] : [])));
}

async function warehousesFrom(erp: ErpClient | null): Promise<ErpWarehouse[] | null> {
  const answer = await erp?.warehousesForPacking();
  return answer?.ok === true ? answer.value : null;
}

const warehouseJson = ({ id, code, name }: ErpWarehouse) => ({ id, code, name });

function parcelJson(row: ParcelRow, contents: ErpPackingContents | undefined) {
  return {
    doId: row.id,
    doNumber: row.doNumber,
    soNumbers: contents?.soNumbers ?? (row.soNumber === null ? [] : [row.soNumber]),
    parcelNo: row.parcelNo,
    parcelCount: row.parcelCount,
    customerName: row.customerName,
    items: contents?.items ?? null,
    warehouseId: row.warehouseId,
    courier: row.courier === null ? null : shownCourier(row.courier),
    trackingNo: row.trackingNo,
    status: row.courierStatus,
    statusLabel: row.courierStatus === null ? null : statusLabel(row.courier, row.courierStatus, row.courierStatusCode),
    statusAt: statusTime(row),
    pickupSlot: row.pickupSlotStart === null || row.pickupSlotEnd === null ? null : { start: row.pickupSlotStart, end: row.pickupSlotEnd },
    packedAt: row.packedAt,
    packedByUserId: row.packedBy,
  };
}

/** What a phone in the warehouse asks (D10). */
export const packingRoutes = new Hono<ConnectedEnv>();

packingRoutes.get('/to-pack', requireCourierAccess(CourierNeed.AWB_SCAN), async (c) => {
  const reading = readWarehouse(new URL(c.req.url).searchParams);
  if ('problem' in reading) return c.json({ error: ApiErrorCode.INVALID_QUERY, message: reading.problem }, 400);
  const database = c.env.HYPERDRIVE;
  if (database === undefined) return c.json({ error: ApiErrorCode.DATABASE_NOT_CONFIGURED, message: NOT_AVAILABLE }, 503);
  const companyId = c.get('companyId');
  const erp = erpClientFrom(c.env, { companyId, actingUser: String(c.get('user').uid) }, new ErpCalls());
  const rows = await inCompany(database.connectionString, companyId, (db) => uncollectedParcels(db, companyId, reading.warehouseId));
  const doIds = rows.map(({ id }) => id);
  const [warehouses, contents] = await Promise.all([warehousesFrom(erp), contentsOf(erp, doIds)]);
  const { toPack = [], packed = [] } = Object.groupBy(rows, ({ packedAt }) => (packedAt === null ? 'toPack' : 'packed'));
  const shown = (some: ParcelRow[]) => some.map((row) => parcelJson(row, contents.get(row.id)));
  return c.json({ warehouses: warehouses?.filter(({ isActive }) => isActive).map(warehouseJson) ?? null, toPack: shown(toPack), packed: shown(packed) });
});

packingRoutes.post('/scan', requireCourierAccess(CourierNeed.AWB_SCAN), async (c) => {
  const scan = readScan(parsedJson(await c.req.text()));
  if ('problems' in scan) return c.json({ error: ApiErrorCode.INVALID_BODY, message: scan.problems.join(' ') }, 400);
  const database = c.env.HYPERDRIVE;
  if (database === undefined) return c.json({ error: ApiErrorCode.DATABASE_NOT_CONFIGURED, message: NOT_AVAILABLE }, 503);
  const companyId = c.get('companyId');
  const { uid: userId } = c.get('user');
  const inOneCompany = companyDatabase(database.connectionString, companyId);
  const parcel = await inOneCompany((db) => findParcelByTrackingNo(db, companyId, scan.trackingNo));
  const notOurs = { result: ScanOutcome.NOT_FOUND, message: NOT_OURS, parcel: null, otherWarehouse: null };
  if (parcel === null) return c.json(notOurs);

  const erp = erpClientFrom(c.env, { companyId, actingUser: String(userId) }, new ErpCalls());
  const isHere = parcel.warehouseId === scan.warehouseId;
  const warehouses = isHere ? null : await warehousesFrom(erp);
  if (warehouses !== null && !warehouses.some(({ id }) => id.toLowerCase() === scan.warehouseId)) {
    return c.json({ error: ApiErrorCode.WAREHOUSE_NOT_FOUND, message: 'Your warehouse was not found. Please pick it again.' }, 404);
  }
  const scanned = await scanParcel(inOneCompany, companyId, { doId: parcel.id, warehouseId: scan.warehouseId, userId });
  if (scanned === null) return c.json(notOurs);
  const contents = await contentsOf(erp, [parcel.id]);
  const owner = warehouses?.find(({ id }) => id.toLowerCase() === parcel.warehouseId);
  const otherWarehouse = isHere || parcel.warehouseId === null ? null : { id: parcel.warehouseId, code: owner?.code ?? null, name: owner?.name ?? null };
  const message = scanned.result === ScanOutcome.PACKED && otherWarehouse !== null ? packedElsewhere(parcel.courier, otherWarehouse.name) : scanned.message;
  return c.json({ result: scanned.result, message, parcel: parcelJson({ ...parcel, ...scanned.row }, contents.get(parcel.id)), otherWarehouse });
});
