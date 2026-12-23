import { CourierStatus, type CourierCode, type FoundParcel } from '../courier/courier';
import { isCollected } from '../courier/status-label';
import type { CompanyDatabase } from '../db/client';
import { closeAttempts, findUncertainAttempts, saveBooked, type ExistingOrder, type UncertainAttempt } from '../db/courier-orders';
import { saveStatusEvents } from '../db/status-events';

const CLOCKS_MAY_DIFFER_MS = 30_000;

function lastAttemptBeforeOrder({ history }: FoundParcel, attempts: UncertainAttempt[]): UncertainAttempt | null {
  const madeAt = history[0]?.occurredAt.getTime() ?? Date.now();
  return attempts.findLast(({ createdAt }) => createdAt.getTime() - CLOCKS_MAY_DIFFER_MS <= madeAt) ?? attempts[0] ?? null;
}

/** The latest status we know the meaning of, under the courier's latest code (D5). */
export function latestStatus({ history }: FoundParcel): { status: CourierStatus; statusCode: string | null; statusAt: Date } {
  const last = history.at(-1);
  const known = history.findLast(({ status }) => status !== null);
  return { status: known?.status ?? CourierStatus.BOOKED, statusCode: last?.statusCode ?? null, statusAt: last?.occurredAt ?? new Date() };
}

/** Whether the courier has collected a parcel it knows. */
export const wasCollected = (code: CourierCode, { history }: FoundParcel): boolean => history.some(({ status, statusCode }) => isCollected(code, status, statusCode));

/**
 * Saves an order that was found at the courier as the order of this DO (D24).
 * When an earlier attempt made it, the DO gets that attempt's details back and the answer is true, so staff can be told.
 */
export async function adoptOrder(
  db: CompanyDatabase,
  companyId: number,
  adopted: { doId: string; courier: CourierCode; found: FoundParcel; erpNotUpdated: string },
): Promise<boolean> {
  const { doId, courier, found, erpNotUpdated } = adopted;
  const { trackingNo, history } = found;
  const attempts = await findUncertainAttempts(db, companyId, [doId]);
  const maker = lastAttemptBeforeOrder(found, attempts);
  const isEarlier = maker !== null && maker.id !== attempts.at(-1)?.id;
  const order: ExistingOrder = { trackingNo, ...latestStatus(found), bookedAt: history[0]?.occurredAt ?? new Date(), feeEstimateSen: null };
  await saveBooked(db, companyId, { doId, attemptId: maker?.id ?? null, order, reply: null, erpNotUpdated, sent: isEarlier ? maker.request : null });
  await saveStatusEvents(db, companyId, { doId, courier, trackingNo, history, needsErp: wasCollected(courier, found) });
  const others = attempts.filter(({ id }) => id !== maker?.id).map(({ id }) => id);
  if (others.length > 0) await closeAttempts(db, companyId, others, 'The courier already had an order from another attempt.');
  return isEarlier;
}
