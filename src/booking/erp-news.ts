import { CourierStatus, type CourierCode } from '../courier/courier';
import { isCollected } from '../courier/status-label';
import { DoStatus } from '../db/schema';

const ARRIVED: ReadonlySet<DoStatus> = new Set([DoStatus.SIGNED, DoStatus.DELIVERED, DoStatus.INVOICED]);
const ON_ITS_WAY: ReadonlySet<DoStatus> = new Set([DoStatus.IN_TRANSIT, ...ARRIVED]);

/** Whether a courier status says something the ERP does not have yet, by what its DO says now. The ERP hears once that a parcel was collected, delivered or cancelled (D5). */
export function isNewToErp(doStatus: DoStatus, courier: CourierCode, { status, statusCode }: { status: CourierStatus | null; statusCode: string | null }): boolean {
  if (status === CourierStatus.CANCELLED) return doStatus !== DoStatus.CANCELLED;
  if (status === CourierStatus.DELIVERED) return !ARRIVED.has(doStatus);
  return isCollected(courier, status, statusCode) && !ON_ITS_WAY.has(doStatus);
}
