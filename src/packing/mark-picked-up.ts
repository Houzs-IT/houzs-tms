import { hasNoOrder, saveFoundStatus } from '../booking/adopt';
import { bookEach } from '../booking/book-each';
import { isCancelAsked } from '../booking/cancel-words';
import type { BookingContext } from '../booking/context';
import { hasCollected } from '../booking/has-collected';
import { COURIER_NAMES, shownCourier } from '../courier/company-couriers';
import { CourierStatus, FindBy, Outcome, isAnswer, type Answer, type CourierCode, type FoundParcel } from '../courier/courier';
import { statusLabel } from '../courier/status-label';
import type { CompanyDatabase } from '../db/client';
import { findSilentCouriers, forgetOutage } from '../db/courier-outages';
import { findDeliveryOrders, type DeliveryOrderRow } from '../db/courier-orders';
import { saveManualPickup } from '../db/manual-pickups';
import { keepTurns, releaseTurns, takeTurns } from '../db/parcel-turns';
import { DoStatus, EventSource } from '../db/schema';
import { findStatusEvents, type StatusEventRow } from '../db/status-events';
import { ringStatusBells } from '../statuses/bells';

/** How marking one parcel ended, as `contracts/tms.openapi.json` explains it. */
export enum MarkOutcome {
  MARKED = 'MARKED',
  COURIER_ANSWERED = 'COURIER_ANSWERED',
}

/** Why a parcel was not marked, when the courier has not answered either. */
export enum MarkRefusal {
  NOT_FOUND = 'NOT_FOUND',
  NOT_ALLOWED = 'NOT_ALLOWED',
  BUSY = 'BUSY',
}

/** `message` is null only when the parcel is marked and the ERP knows it. */
export interface MarkResult {
  doId: string;
  doNumber: string;
  result: MarkOutcome;
  message: string | null;
}

interface Refused {
  refusal: MarkRefusal;
  message: string;
}

interface Markable {
  row: DeliveryOrderRow;
  courier: CourierCode;
  trackingNo: string;
}

const NOT_FOUND: Refused = { refusal: MarkRefusal.NOT_FOUND, message: 'This delivery order was not found.' };
const BUSY: Refused = { refusal: MarkRefusal.BUSY, message: 'Someone else is working on this parcel. Please try again in a moment.' };

const nameOf = (courier: CourierCode) => COURIER_NAMES[shownCourier(courier)];
const notAllowed = (why: string): Refused => ({ refusal: MarkRefusal.NOT_ALLOWED, message: `${why} Nothing changed.` });

function markable(row: DeliveryOrderRow, events: StatusEventRow[], silent: ReadonlySet<CourierCode>): Markable | Refused {
  const { courier, trackingNo } = row;
  if (row.doStatus === DoStatus.CANCELLED || row.courierStatus === CourierStatus.CANCELLED) return notAllowed('This parcel is cancelled.');
  if (hasCollected(row, events)) return notAllowed('This parcel is already collected.');
  if (isCancelAsked(row)) return notAllowed('Staff asked to cancel this parcel.');
  if (courier === null || trackingNo === null || row.courierStatus !== CourierStatus.PACKED) return notAllowed('Only a packed parcel can be marked as picked up.');
  if (!silent.has(courier)) return notAllowed(`This is only possible when ${nameOf(courier)} has given the TMS no answer for 1 day.`);
  return { row, courier, trackingNo };
}

/** The parcels among these that staff may mark as picked up now. */
export async function findMarkable(db: CompanyDatabase, companyId: number, rows: DeliveryOrderRow[]): Promise<ReadonlySet<string>> {
  const silent = await findSilentCouriers(db, companyId);
  const packed = rows.filter(({ courier, courierStatus }) => courier !== null && silent.has(courier) && courierStatus === CourierStatus.PACKED);
  if (packed.length === 0) return new Set();
  const events = await findStatusEvents(
    db,
    companyId,
    packed.map(({ id }) => id),
  );
  return new Set(packed.filter((row) => !('refusal' in markable(row, events, silent))).map(({ id }) => id));
}

async function findToMark(db: CompanyDatabase, companyId: number, doId: string): Promise<Markable | Refused> {
  const [row] = await findDeliveryOrders(db, companyId, [doId]);
  return row === undefined ? NOT_FOUND : markable(row, await findStatusEvents(db, companyId, [doId]), await findSilentCouriers(db, companyId));
}

async function saveAnswer(db: CompanyDatabase, companyId: number, { row, courier }: Markable, found: FoundParcel | null): Promise<void> {
  await forgetOutage(db, companyId, courier);
  if (found !== null) await saveFoundStatus(db, companyId, { doId: row.id, doStatus: row.doStatus, courier, found, source: EventSource.MANUAL });
}

function answeredWords({ courier, courierStatus, courierStatusCode }: DeliveryOrderRow, code: CourierCode, hasOrder: boolean): string {
  if (!hasOrder || courierStatus === null) return hasNoOrder(code);
  return `${nameOf(code)} answers again, so its status is used: ${statusLabel(courier, courierStatus, courierStatusCode)}.`;
}

/**
 * Marks a packed parcel as collected, by the word of a person, while its courier gives no answer (D19).
 * The courier is asked once more first. When it answers, its answer counts and nothing is marked.
 * The ERP hears it in the same way as a pickup that the courier reports, and what it has not heard then is finished by the timer.
 */
export async function markPickedUp(context: BookingContext, { doId, reason, userId }: { doId: string; reason: string; userId: number }): Promise<MarkResult | Refused> {
  const { inCompany, companyId, couriers } = context;
  const holder = crypto.randomUUID();
  const parcel = await inCompany(async (db) => {
    const toMark = await findToMark(db, companyId, doId);
    if ('refusal' in toMark) return toMark;
    return (await takeTurns(db, companyId, [doId], holder)).length === 0 ? BUSY : toMark;
  });
  if ('refusal' in parcel) return parcel;

  const { courier, trackingNo } = parcel;
  const [asked] = (await couriers.withCode(courier)?.findOrders(FindBy.TRACKING_NO, [trackingNo])) ?? [];
  const answer: Answer<FoundParcel | null> | undefined = asked?.result;
  const isAnswered = answer !== undefined && isAnswer(answer);
  const found = answer?.outcome === Outcome.OK ? answer.value : null;
  const refused = await inCompany(async (db) => {
    await keepTurns(db, companyId, [doId], holder);
    const toMark = isAnswered ? parcel : await findToMark(db, companyId, doId);
    if (isAnswered) await saveAnswer(db, companyId, parcel, found);
    else if (!('refusal' in toMark)) await saveManualPickup(db, companyId, { doId, courier, trackingNo, markedBy: userId, reason });
    await releaseTurns(db, companyId, [doId], holder);
    return 'refusal' in toMark ? toMark : null;
  });
  if (refused !== null) return refused;

  await bookEach(context, { newOrder: null, parcels: [{ doId, details: null }] }, null);
  await ringStatusBells(context, [doId]);
  const [row] = await inCompany((db) => findDeliveryOrders(db, companyId, [doId]));
  if (row === undefined) return NOT_FOUND;
  const { doNumber, lastErrorMessage } = row;
  if (isAnswered) return { doId, doNumber, result: MarkOutcome.COURIER_ANSWERED, message: answeredWords(row, courier, found !== null) };
  return { doId, doNumber, result: MarkOutcome.MARKED, message: lastErrorMessage };
}
