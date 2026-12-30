import { CourierStatus, type CourierCode } from '../courier/courier';
import type { CompanyDatabase } from './client';
import { EventSource, manualPickups } from './schema';
import { MARKED_BY_STAFF, saveLatestStatus, saveStatusEvents } from './status-events';

/** A parcel that a person marks as collected. */
export interface ManualPickup {
  doId: string;
  courier: CourierCode;
  trackingNo: string;
  markedBy: number;
  reason: string;
}

/** Marks a parcel as collected now, and records who did it and why. The ERP still has to hear it. */
export async function saveManualPickup(db: CompanyDatabase, companyId: number, { doId, courier, trackingNo, markedBy, reason }: ManualPickup): Promise<void> {
  const markedAt = new Date();
  const status = CourierStatus.IN_TRANSIT;
  const isShown = await saveLatestStatus(db, companyId, doId, { status, statusCode: MARKED_BY_STAFF, statusAt: markedAt, hasParcel: true });
  if (!isShown) throw new Error('the parcel has a later status than now');
  const step = { status, statusCode: MARKED_BY_STAFF, occurredAt: markedAt, isTimeExact: true, raw: {} };
  await saveStatusEvents(db, companyId, { doId, courier, trackingNo, history: [step], needsErp: () => true, source: EventSource.MANUAL });
  await db.insert(manualPickups).values({ companyId, deliveryOrderId: doId, markedBy, markedAt, reason }).prepare('save_manual_pickup').execute();
}
