import { isCancelAsked } from '../booking/cancel-words';
import { hasCollected } from '../booking/has-collected';
import { COURIER_NAMES, shownCourier } from '../courier/company-couriers';
import { CourierStatus, type CourierCode } from '../courier/courier';
import { timeWords } from '../courier/malaysia-time';
import type { CompanyDatabase, InCompany } from '../db/client';
import type { DeliveryOrderRow } from '../db/courier-orders';
import { findWarehouseSettings } from '../db/courier-settings';
import { lockParcel, savePacked, saveScan } from '../db/packing';
import { askForWhatsapp } from '../db/scan-whatsapps';
import { DoStatus } from '../db/schema';
import { findStatusEvents, type StatusEventRow } from '../db/status-events';

/** What one AWB scan found, as `contracts/tms.openapi.json` explains it. Only PACKED changes the parcel. */
export enum ScanOutcome {
  PACKED = 'PACKED',
  ALREADY_PACKED = 'ALREADY_PACKED',
  CANCELLED = 'CANCELLED',
  CANCEL_ASKED = 'CANCEL_ASKED',
  COLLECTED = 'COLLECTED',
  NOT_FOUND = 'NOT_FOUND',
}

/** The parcel somebody scans, and the warehouse that person works in. */
export interface Scan {
  doId: string;
  warehouseId: string;
  userId: number;
  canSendWhatsapp: boolean;
}

/** The DO after the scan, and what staff read. `whatsappScanId` is set when the delivery man must be told now. */
export interface Scanned {
  row: DeliveryOrderRow;
  result: Exclude<ScanOutcome, ScanOutcome.NOT_FOUND>;
  message: string;
  whatsappScanId: string | null;
}

const nameOf = (courier: CourierCode | null): string => (courier === null ? 'The courier' : COURIER_NAMES[shownCourier(courier)]);

/** What staff read when they pack a parcel of another warehouse. `warehouseName` is null when the ERP gave no answer. */
export const packedElsewhere = (courier: CourierCode | null, warehouseName: string | null): string =>
  `Packed. ${nameOf(courier)} collects it at ${warehouseName ?? 'another warehouse'}, so do not put it with the parcels here.`;

/** Why a scan does not pack this parcel, by all its statuses, or null when it does. */
export function refusalOf(row: DeliveryOrderRow, events: StatusEventRow[]): Pick<Scanned, 'result' | 'message'> | null {
  const name = nameOf(row.courier);
  if (row.doStatus === DoStatus.CANCELLED || row.courierStatus === CourierStatus.CANCELLED) {
    return { result: ScanOutcome.CANCELLED, message: `Do not give this parcel to ${name}. It is cancelled. Put it aside and tell Purchasing.` };
  }
  if (hasCollected(row, events)) return { result: ScanOutcome.COLLECTED, message: `${name} already collected this parcel. Nothing changed.` };
  if (isCancelAsked(row)) {
    return { result: ScanOutcome.CANCEL_ASKED, message: `Do not give this parcel to ${name} yet. Staff asked to cancel it and ${name} has not confirmed. Put it aside and tell Purchasing.` };
  }
  if (row.packedAt === null) return null;
  return { result: ScanOutcome.ALREADY_PACKED, message: `This parcel was already packed on ${timeWords(row.packedAt)}. Nothing changed.` };
}

async function hasDeliveryMan(db: CompanyDatabase, companyId: number, warehouseId: string | null): Promise<boolean> {
  const settings = warehouseId === null ? null : await findWarehouseSettings(db, companyId, warehouseId);
  return settings !== null && settings.deliveryManPhone !== null;
}

async function scanLocked(db: CompanyDatabase, companyId: number, { doId, warehouseId, userId, canSendWhatsapp }: Scan): Promise<Scanned | null> {
  const row = await lockParcel(db, companyId, doId);
  if (row === null) return null;
  const scanId = await saveScan(db, companyId, { doId, warehouseId, scannedBy: userId });
  const refusal = refusalOf(row, await findStatusEvents(db, companyId, [doId]));
  if (refusal !== null) return { row, ...refusal, whatsappScanId: null };
  await savePacked(db, companyId, { doId, packedBy: userId, packedAt: new Date() });
  const mustTell = canSendWhatsapp && (await hasDeliveryMan(db, companyId, row.warehouseId));
  if (mustTell) await askForWhatsapp(db, companyId, scanId);
  const packed = await lockParcel(db, companyId, doId);
  return packed === null ? null : { row: packed, result: ScanOutcome.PACKED, message: 'Packed. Put it with the parcels for pickup.', whatsappScanId: mustTell ? scanId : null };
}

/** Marks a parcel packed after its AWB was scanned, or says why not. The stock never moves here. Null when the DO is gone. */
export const scanParcel = (inCompany: InCompany, companyId: number, scan: Scan): Promise<Scanned | null> => inCompany((db) => scanLocked(db, companyId, scan));
