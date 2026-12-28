import { isRecord } from '../courier/json';
import { isUuid } from '../erp/client';

const LONGEST_TRACKING_NO = 100;

/** What the scanner read, and the warehouse the person picked on the phone. */
export interface ScanRequest {
  trackingNo: string;
  warehouseId: string;
}

/** Reads the body of one scan. A tracking number typed in small letters counts too. */
export function readScan(body: unknown): ScanRequest | { problems: string[] } {
  const { trackingNo, warehouseId } = isRecord(body) ? body : {};
  const number = typeof trackingNo === 'string' ? trackingNo.trim().toUpperCase() : '';
  const problems: string[] = [];
  if (number === '' || number.length > LONGEST_TRACKING_NO) problems.push('Scan or type a tracking number.');
  if (typeof warehouseId !== 'string' || !isUuid(warehouseId)) return { problems: [...problems, 'Pick your warehouse first.'] };
  return problems.length > 0 ? { problems } : { trackingNo: number, warehouseId: warehouseId.toLowerCase() };
}

/** Reads `warehouseId` from the address. It is null when none is picked yet. */
export function readWarehouse(params: URLSearchParams): { warehouseId: string | null } | { problem: string } {
  const warehouseId = params.get('warehouseId');
  if (warehouseId === null) return { warehouseId };
  return isUuid(warehouseId) ? { warehouseId: warehouseId.toLowerCase() } : { problem: 'The warehouse id is not valid.' };
}
