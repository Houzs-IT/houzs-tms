import { Hono, type Context } from 'hono';
import { CourierNeed } from '../auth/access';
import { requireCourierAccess, type AuthBindings, type AuthVariables } from '../auth/middleware';
import { parsedJson } from '../courier/json';
import { inCompany, type DatabaseBindings } from '../db/client';
import { findCourierSettings, saveCourierSettings, type CourierSettingsRow } from '../db/courier-settings';
import { ErpFailure, erpClientFrom, type ErpBindings, type ErpWarehouse } from '../erp/client';
import { ApiErrorCode, NOT_AVAILABLE } from './errors';
import { readWarehouseSettings } from './settings-body';

interface SettingsEnv {
  Bindings: AuthBindings & DatabaseBindings & ErpBindings;
  Variables: AuthVariables;
}

function settingsJson(warehouse: ErpWarehouse, row: CourierSettingsRow | undefined) {
  const { id, code, name, isActive } = warehouse;
  const base = { warehouseId: id, code, name, isActive };
  if (row === undefined) return { ...base, sender: null, deliveryMan: null, updatedAt: null };
  return {
    ...base,
    sender: { name: row.senderName, phone: row.senderPhone, address: row.senderAddress, postcode: row.senderPostcode },
    deliveryMan: row.deliveryManName === null || row.deliveryManPhone === null ? null : { name: row.deliveryManName, phone: row.deliveryManPhone },
    updatedAt: row.updatedAt,
  };
}

function connections(c: Context<SettingsEnv>) {
  const database = c.env.HYPERDRIVE;
  if (database === undefined) return { missing: ApiErrorCode.DATABASE_NOT_CONFIGURED };
  const erp = erpClientFrom(c.env, { companyId: c.get('companyId'), actingUser: String(c.get('user').uid) });
  if (erp === null) return { missing: ApiErrorCode.ERP_NOT_CONFIGURED };
  return { erp, connectionString: database.connectionString };
}

function erpFailureJson(failure: ErpFailure, noAnswerMessage: string) {
  if (failure === ErpFailure.REFUSED) return { error: ApiErrorCode.ERP_REFUSED, message: NOT_AVAILABLE };
  return { error: ApiErrorCode.ERP_UNAVAILABLE, message: noAnswerMessage };
}

export const settingsRoutes = new Hono<SettingsEnv>();

settingsRoutes.get('/warehouses', requireCourierAccess(CourierNeed.READ_SETTINGS), async (c) => {
  const connected = connections(c);
  if ('missing' in connected) return c.json({ error: connected.missing, message: NOT_AVAILABLE }, 503);
  const companyId = c.get('companyId');
  const [warehouses, rows] = await Promise.all([
    connected.erp.warehouses(),
    inCompany(connected.connectionString, companyId, (db) => findCourierSettings(db, companyId)),
  ]);
  if (!warehouses.ok) return c.json(erpFailureJson(warehouses.failure, 'The ERP did not answer. Please try again.'), 503);
  const rowOf = new Map(rows.map((row) => [row.warehouseId, row]));
  const shown = warehouses.value.filter(({ id, isActive }) => isActive || rowOf.has(id));
  return c.json({ warehouses: shown.map((warehouse) => settingsJson(warehouse, rowOf.get(warehouse.id))) });
});

settingsRoutes.put('/warehouses/:warehouseId', requireCourierAccess(CourierNeed.CHANGE_SETTINGS), async (c) => {
  const reading = readWarehouseSettings(parsedJson(await c.req.text()));
  if ('problems' in reading) return c.json({ error: ApiErrorCode.INVALID_BODY, message: reading.problems.join(' ') }, 400);
  const connected = connections(c);
  if ('missing' in connected) return c.json({ error: connected.missing, message: NOT_AVAILABLE }, 503);
  const warehouses = await connected.erp.warehouses();
  if (!warehouses.ok) return c.json(erpFailureJson(warehouses.failure, 'The ERP did not answer. Nothing was saved. Please try again.'), 503);
  const warehouseId = c.req.param('warehouseId').toLowerCase();
  const warehouse = warehouses.value.find(({ id }) => id === warehouseId);
  if (warehouse === undefined) {
    return c.json({ error: ApiErrorCode.WAREHOUSE_NOT_FOUND, message: 'This warehouse was not found in your company.' }, 404);
  }
  const companyId = c.get('companyId');
  const change = { companyId, warehouseId, settings: reading.settings, savedBy: c.get('user').uid };
  const saved = await inCompany(connected.connectionString, companyId, (db) => saveCourierSettings(db, change));
  return c.json(settingsJson(warehouse, saved));
});
