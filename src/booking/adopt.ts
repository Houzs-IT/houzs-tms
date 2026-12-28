import { CourierStatus, type CourierCode, type FoundParcel } from '../courier/courier';
import { malaysiaDate } from '../courier/malaysia-time';
import { isCollected } from '../courier/status-label';
import type { CompanyDatabase } from '../db/client';
import { closeAttempts, findUncertainAttempts, saveBooked, type ExistingOrder, type SavedOrderDetails, type UncertainAttempt } from '../db/courier-orders';
import type { EventSource, SentOrder } from '../db/schema';
import { saveExpectedDelivery, saveLatestStatus, saveStatusEvents } from '../db/status-events';

/** The latest status we know the meaning of, under the courier's latest code (D5). */
export function latestStatus({ history }: FoundParcel): { status: CourierStatus; statusCode: string | null; statusAt: Date | null } {
  const last = history.at(-1);
  const known = history.findLast(({ status }) => status !== null);
  return { status: known?.status ?? CourierStatus.BOOKED, statusCode: last?.statusCode ?? null, statusAt: last?.occurredAt ?? null };
}

/** Whether the courier has collected a parcel it knows. The whole history counts, because the last code can be one we do not know. */
export const wasCollected = (code: CourierCode, { history }: FoundParcel): boolean => history.some(({ status, statusCode }) => isCollected(code, status, statusCode));

const DETAILS = ['weightG', 'lengthMm', 'widthMm', 'heightMm', 'declaredValueSen'] as const;

function possibleMakers({ booked }: FoundParcel, attempts: UncertainAttempt[]): SentOrder[] {
  const requests = attempts.flatMap(({ request }) => (request === null ? [] : [request]));
  const onDay = booked.pickupDate === null ? requests : requests.filter(({ pickupSlot }) => malaysiaDate(new Date(pickupSlot.start)) === booked.pickupDate);
  const alike = onDay.filter((request) => DETAILS.every((field) => booked[field] === null || booked[field] === request[field]));
  return alike.length > 0 ? alike : onDay;
}

function agreedOn<T>(makers: SentOrder[], valueOf: (request: SentOrder) => T): T | null {
  const values = makers.map(valueOf);
  const [first] = values;
  return first !== undefined && values.every((value) => JSON.stringify(value) === JSON.stringify(first)) ? first : null;
}

const sentDetails = ({ weightG, lengthMm, widthMm, heightMm, declaredValueSen, returnWarehouseId }: SentOrder) => ({ weightG, lengthMm, widthMm, heightMm, declaredValueSen, returnWarehouseId });

function detailsToKeep(found: FoundParcel, makers: SentOrder[]): SavedOrderDetails {
  const slot = agreedOn(makers, ({ pickupSlot }) => pickupSlot);
  const sent = agreedOn(makers, sentDetails);
  const said = Object.fromEntries(DETAILS.flatMap((field) => (found.booked[field] === null ? [] : [[field, found.booked[field]]])));
  return { ...sent, ...said, pickupSlotStart: slot === null ? null : new Date(slot.start), pickupSlotEnd: slot === null ? null : new Date(slot.end) };
}

/**
 * Saves an order that was found at the courier as the order of this DO (D24).
 * The DO gets the pickup slot and details the courier says it has. What the courier does not say comes from our attempts, and only when they all agree.
 */
export async function adoptOrder(
  db: CompanyDatabase,
  companyId: number,
  adopted: { doId: string; courier: CourierCode; found: FoundParcel; erpNotUpdated: string; source: EventSource },
): Promise<void> {
  const { doId, courier, found, erpNotUpdated, source } = adopted;
  const { trackingNo, history } = found;
  const attempts = await findUncertainAttempts(db, companyId, [doId]);
  const makers = possibleMakers(found, attempts);
  const isMakerKnown = agreedOn(makers, (request) => ({ ...sentDetails(request), slot: request.pickupSlot })) !== null;
  const maker = attempts.length === 1 ? attempts[0] : attempts.find(({ request }) => isMakerKnown && request === makers[0]);
  const order: ExistingOrder = { trackingNo, ...latestStatus(found), bookedAt: history[0]?.occurredAt ?? new Date(), feeEstimateSen: null };
  await saveBooked(db, companyId, { doId, attemptId: maker?.id ?? null, order, reply: null, erpNotUpdated, details: detailsToKeep(found, makers) });
  await saveExpectedDelivery(db, companyId, doId, { expected: found.expected, statusAt: null });
  await saveStatusEvents(db, companyId, { doId, courier, trackingNo, history, needsErp: wasCollected(courier, found), source });
  const others = attempts.filter(({ id }) => id !== maker?.id).map(({ id }) => id);
  if (others.length > 0) await closeAttempts(db, companyId, others, 'The courier has an order from another attempt, or did not say which attempt made it.');
}

/** Saves what the courier now says about an order this DO already has. */
export async function saveFoundStatus(
  db: CompanyDatabase,
  companyId: number,
  { doId, courier, found, source }: { doId: string; courier: CourierCode; found: FoundParcel; source: EventSource },
): Promise<void> {
  const latest = latestStatus(found);
  const needsErp = latest.status === CourierStatus.CANCELLED || wasCollected(courier, found);
  await saveLatestStatus(db, companyId, doId, latest);
  await saveExpectedDelivery(db, companyId, doId, { expected: found.expected, statusAt: latest.statusAt });
  await saveStatusEvents(db, companyId, { doId, courier, trackingNo: found.trackingNo, history: found.history, needsErp, source });
}
