import { Hono } from 'hono';
import { CourierNeed } from '../auth/access';
import { requireCourierAccess } from '../auth/middleware';
import { chunksOf } from '../chunks';
import { connectClientFrom, type ConnectBindings } from '../connect/client';
import { shownCourier } from '../courier/company-couriers';
import { parsedJson } from '../courier/json';
import { statusLabel, statusTime } from '../courier/status-label';
import { companyDatabase, inCompany } from '../db/client';
import { findParcelByTrackingNo } from '../db/packing';
import type { ParcelRow } from '../db/parcels';
import { findWhatsappStates, type WhatsappState } from '../db/scan-whatsapps';
import { ErpCalls } from '../erp/calls';
import { DOS_PER_CALL, erpClientFrom, type ErpClient, type ErpPackingContents, type ErpWarehouse } from '../erp/client';
import { ScanOutcome, packedElsewhere, scanParcel } from '../packing/scan-parcel';
import { TellResult, tellDeliveryMan, toldWords } from '../packing/tell-delivery-man';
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

function parcelJson(row: ParcelRow, contents: ErpPackingContents | undefined, whatsapp: WhatsappState | undefined) {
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
    whatsapp: whatsapp ?? null,
  };
}

interface PackingEnv extends ConnectedEnv {
  Bindings: ConnectedEnv['Bindings'] & ConnectBindings;
}

/** What a phone in the warehouse asks (D10). */
export const packingRoutes = new Hono<PackingEnv>();

packingRoutes.get('/to-pack', requireCourierAccess(CourierNeed.AWB_SCAN), async (c) => {
  const reading = readWarehouse(new URL(c.req.url).searchParams);
  if ('problem' in reading) return c.json({ error: ApiErrorCode.INVALID_QUERY, message: reading.problem }, 400);
  const database = c.env.HYPERDRIVE;
  if (database === undefined) return c.json({ error: ApiErrorCode.DATABASE_NOT_CONFIGURED, message: NOT_AVAILABLE }, 503);
  const companyId = c.get('companyId');
  const erp = erpClientFrom(c.env, { companyId, actingUser: String(c.get('user').uid) }, new ErpCalls());
  const { rows, whatsapps } = await inCompany(database.connectionString, companyId, async (db) => {
    const uncollected = await uncollectedParcels(db, companyId, reading.warehouseId);
    const packedIds = uncollected.filter(({ packedAt }) => packedAt !== null).map(({ id }) => id);
    return { rows: uncollected, whatsapps: await findWhatsappStates(db, companyId, packedIds) };
  });
  const doIds = rows.map(({ id }) => id);
  const [warehouses, contents] = await Promise.all([warehousesFrom(erp), contentsOf(erp, doIds)]);
  const { toPack = [], packed = [] } = Object.groupBy(rows, ({ packedAt }) => (packedAt === null ? 'toPack' : 'packed'));
  const shown = (some: ParcelRow[]) => some.map((row) => parcelJson(row, contents.get(row.id), whatsapps.get(row.id)));
  return c.json({ warehouses: warehouses?.filter(({ isActive }) => isActive).map(warehouseJson) ?? null, toPack: shown(toPack), packed: shown(packed) });
});

packingRoutes.post('/scan', requireCourierAccess(CourierNeed.AWB_SCAN), async (c) => {
  const scan = readScan(parsedJson(await c.req.text()));
  if ('problems' in scan) return c.json({ error: ApiErrorCode.INVALID_BODY, message: scan.problems.join(' ') }, 400);
  const database = c.env.HYPERDRIVE;
  if (database === undefined) return c.json({ error: ApiErrorCode.DATABASE_NOT_CONFIGURED, message: NOT_AVAILABLE }, 503);
  const companyId = c.get('companyId');
  const { uid: userId, companies } = c.get('user');
  const inOneCompany = companyDatabase(database.connectionString, companyId);
  const parcel = await inOneCompany((db) => findParcelByTrackingNo(db, companyId, scan.trackingNo));
  const notOurs = { result: ScanOutcome.NOT_FOUND, message: NOT_OURS, parcel: null, otherWarehouse: null, whatsapp: null };
  if (parcel === null) return c.json(notOurs);

  const erp = erpClientFrom(c.env, { companyId, actingUser: String(userId) }, new ErpCalls());
  const isHere = parcel.warehouseId === scan.warehouseId;
  const warehouses = isHere ? null : await warehousesFrom(erp);
  if (warehouses !== null && !warehouses.some(({ id }) => id.toLowerCase() === scan.warehouseId)) {
    return c.json({ error: ApiErrorCode.WAREHOUSE_NOT_FOUND, message: 'Your warehouse was not found. Please pick it again.' }, 404);
  }
  const connect = connectClientFrom(c.env);
  const scanned = await scanParcel(inOneCompany, companyId, { doId: parcel.id, warehouseId: scan.warehouseId, userId, canSendWhatsapp: connect !== null });
  if (scanned === null) return c.json(notOurs);
  const { row, whatsappScanId } = scanned;
  const companyCode = companies.find(({ id }) => id === companyId)?.code ?? '';
  const [contents, told] = await Promise.all([
    contentsOf(erp, [parcel.id]),
    connect === null || whatsappScanId === null ? null : tellDeliveryMan({ inCompany: inOneCompany, companyId, companyCode, connect }, whatsappScanId, row),
  ]);
  const whatsapps = await inOneCompany((db) => findWhatsappStates(db, companyId, [parcel.id]));
  const owner = warehouses?.find(({ id }) => id.toLowerCase() === parcel.warehouseId);
  const otherWarehouse = isHere || parcel.warehouseId === null ? null : { id: parcel.warehouseId, code: owner?.code ?? null, name: owner?.name ?? null };
  const message = scanned.result === ScanOutcome.PACKED && otherWarehouse !== null ? packedElsewhere(parcel.courier, otherWarehouse.name) : scanned.message;
  const whatsapp = told === null ? null : { message: toldWords(told, row), sentText: told.result === TellResult.SENT ? told.text : null };
  return c.json({ result: scanned.result, message, parcel: parcelJson({ ...parcel, ...row }, contents.get(parcel.id), whatsapps.get(parcel.id)), otherWarehouse, whatsapp });
});
