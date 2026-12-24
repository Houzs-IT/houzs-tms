import { COURIER_NAMES, shownCourier } from '../courier/company-couriers';
import { CourierStatus } from '../courier/courier';
import { isCollected } from '../courier/status-label';
import type { CompanyDatabase } from '../db/client';
import { askToCancel, findDeliveryOrders, type DeliveryOrderRow } from '../db/courier-orders';
import { DoStatus } from '../db/schema';
import { BookingStopped, bookParcels } from './book-parcels';
import { BookingOutcome, type BookingResult } from './booking-result';
import { cancelNotSure, isItToldOfCancel, isNotCancelled, notCancelled } from './cancel-words';
import type { BookingContext } from './context';

/** How cancelling one parcel ended, as `contracts/tms.openapi.json` explains it. */
export enum CancelOutcome {
  CANCELLED = 'CANCELLED',
  NOT_CANCELLED = 'NOT_CANCELLED',
  PENDING = 'PENDING',
}

/** Why a cancel was not even tried. */
export enum CancelRefusal {
  NOT_FOUND = 'NOT_FOUND',
  NO_COURIER_ORDER = 'NO_COURIER_ORDER',
  ORDER_NOT_CONFIRMED = 'ORDER_NOT_CONFIRMED',
  BUSY = 'BUSY',
}

/** `message` is null only when it is cancelled. */
export interface CancelResult {
  doId: string;
  doNumber: string;
  result: CancelOutcome;
  message: string | null;
}

/** What staff asked for. */
export interface CancelRequest {
  doId: string;
  reason: string;
  userId: number;
}

type CancelAnswer = CancelResult | { refusal: CancelRefusal };

const SCREEN_WAITS_MS = 40_000;
const TRY_LATER = 'The TMS will try again by itself.';

const answerOf = ({ id: doId, doNumber }: DeliveryOrderRow, result: CancelOutcome, message: string | null): CancelResult => ({ doId, doNumber, result, message });

function answerWithoutAsking(row: DeliveryOrderRow | undefined): CancelAnswer | null {
  if (row === undefined) return { refusal: CancelRefusal.NOT_FOUND };
  const { doStatus, courier, courierOrderRef, courierStatus, courierStatusCode, trackingNo } = row;
  if (doStatus === DoStatus.CANCELLED && (courierStatus === CourierStatus.CANCELLED || courierOrderRef === null)) return answerOf(row, CancelOutcome.CANCELLED, null);
  if (courier === null || courierOrderRef === null) return { refusal: CancelRefusal.NO_COURIER_ORDER };
  if (trackingNo === null) return { refusal: CancelRefusal.ORDER_NOT_CONFIRMED };
  if (!isCollected(courier, courierStatus, courierStatusCode)) return null;
  return answerOf(row, CancelOutcome.NOT_CANCELLED, notCancelled(new Date(), `${COURIER_NAMES[shownCourier(courier)]} has already collected it.`));
}

function answerFrom(row: DeliveryOrderRow, result: BookingResult | undefined): CancelResult {
  if (result?.result === BookingOutcome.CANCELLED) return answerOf(row, CancelOutcome.CANCELLED, null);
  const text = result?.note ?? row.lastErrorMessage;
  if (isNotCancelled(text)) return answerOf(row, CancelOutcome.NOT_CANCELLED, text);
  return answerOf(row, CancelOutcome.PENDING, result?.error?.message ?? row.lastErrorMessage ?? TRY_LATER);
}

/**
 * Cancels a parcel at the courier first, and only then the DO in the ERP.
 * What staff asked is saved on the DO before the courier hears it, so the check of D19 goes on when an answer is lost or this run is cut off.
 */
export async function cancelParcel(context: BookingContext, { doId, reason, userId }: CancelRequest): Promise<CancelAnswer> {
  const { inCompany, companyId } = context;
  const said: { early: CancelAnswer | null; results: BookingResult[] } = { early: null, results: [] };
  const ask = async (db: CompanyDatabase, taken: string[]): Promise<string[]> => {
    const [row] = await findDeliveryOrders(db, companyId, [doId]);
    said.early = answerWithoutAsking(row);
    if (said.early !== null) return [];
    if (row?.courier && row.courierStatus !== CourierStatus.CANCELLED && row.doStatus !== DoStatus.CANCELLED) {
      const notSure = isItToldOfCancel(row.lastErrorMessage) ? row.lastErrorMessage : cancelNotSure(COURIER_NAMES[shownCourier(row.courier)]);
      await askToCancel(db, companyId, { doId, by: userId, reason, notSure });
    }
    return taken;
  };
  const save = (_db: CompanyDatabase, results: BookingResult[]) => {
    said.results = results;
    return Promise.resolve();
  };
  try {
    const answer = { readUntil: new Date(Date.now() + SCREEN_WAITS_MS), stillToBook: ask, save };
    const busy = await bookParcels(context, { newOrder: null, parcels: [{ doId, details: null }] }, answer);
    if (said.early !== null) return said.early;
    if (busy.length > 0) return { refusal: CancelRefusal.BUSY };
  } catch (error) {
    if (!(error instanceof BookingStopped)) throw error;
  }
  const [row] = await inCompany((db) => findDeliveryOrders(db, companyId, [doId]));
  return row === undefined ? { refusal: CancelRefusal.NOT_FOUND } : answerFrom(row, said.results[0]);
}
