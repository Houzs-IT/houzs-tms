import { adoptOrder } from '../booking/adopt';
import { bookEach } from '../booking/book-each';
import type { BookingContext } from '../booking/context';
import { isNewToErp } from '../booking/erp-news';
import type { BookedDetails, FoundStatus } from '../courier/courier';
import { isCollected } from '../courier/status-label';
import { findOpenPush, markPushProcessed, type CourierPushRow } from '../db/courier-pushes';
import { findDoOfLostOrder, findDoOfOrder, lockAgain, saveTrackingUrl, type DeliveryOrderRow } from '../db/courier-orders';
import { saveFeeOfPush } from '../db/fees';
import { releaseTurns, takeTurns } from '../db/parcel-turns';
import { EventSource } from '../db/schema';
import { saveExpectedDelivery, saveLatestStatus, saveStatusEvents } from '../db/status-events';
import { ringHighFeeBells } from '../fees/high-fee';
import { ringStatusBells } from './bells';

const finish = (context: BookingContext, doId: string) => bookEach(context, { newOrder: null, parcels: [{ doId, details: null }] }, null);

const NOT_SAID: BookedDetails = { pickupDate: null, weightG: null, lengthMm: null, widthMm: null, heightMm: null, declaredValueSen: null };

const stepsIn = ({ status, statusCode, occurredAt, raw }: CourierPushRow): FoundStatus[] => (statusCode === null ? [] : [{ status, statusCode, occurredAt, isTimeExact: true, raw }]);

const expectedIn = ({ etaFrom, etaTo }: CourierPushRow) => (etaFrom === null || etaTo === null ? null : { from: etaFrom, to: etaTo });

async function saveStatus({ inCompany, companyId }: BookingContext, push: CourierPushRow, { id: doId, doStatus }: DeliveryOrderRow): Promise<boolean> {
  const { id, courier, trackingNo, status, statusCode, occurredAt } = push;
  const holder = crypto.randomUUID();
  return inCompany(async (db) => {
    if ((await takeTurns(db, companyId, [doId], holder)).length === 0) return false;
    if (statusCode !== null && occurredAt !== null) {
      if (status !== null) await saveLatestStatus(db, companyId, doId, { status, statusCode, statusAt: occurredAt, hasParcel: isCollected(courier, status, statusCode) });
      await saveExpectedDelivery(db, companyId, doId, { expected: expectedIn(push), statusAt: occurredAt });
      await saveStatusEvents(db, companyId, { doId, courier, trackingNo, history: stepsIn(push), needsErp: (step) => isNewToErp(doStatus, courier, step), source: EventSource.WEBHOOK });
    }
    await saveTrackingUrl(db, companyId, doId, push.trackingUrl);
    await saveFeeOfPush(db, companyId, doId, push);
    await markPushProcessed(db, companyId, id);
    await releaseTurns(db, companyId, [doId], holder);
    return true;
  });
}

async function takeLostOrder({ inCompany, companyId }: BookingContext, push: CourierPushRow): Promise<DeliveryOrderRow | null> {
  const { courier, orderRef, trackingNo, trackingUrl } = push;
  const lost = await inCompany((db) => findDoOfLostOrder(db, companyId, { courier, orderRef }));
  if (lost === null) return null;
  const doId = lost.id;
  const holder = crypto.randomUUID();
  const taken = await inCompany(async (db) => {
    if ((await takeTurns(db, companyId, [doId], holder)).length === 0) return null;
    const found = { orderRef, trackingNo, booked: NOT_SAID, expected: expectedIn(push), trackingUrl, history: stepsIn(push) };
    if (await lockAgain(db, companyId, { doId, courier, orderRef })) await adoptOrder(db, companyId, { doId, courier, found, source: EventSource.WEBHOOK });
    await releaseTurns(db, companyId, [doId], holder);
    return findDoOfOrder(db, companyId, { courier, orderRef });
  });
  return taken ?? lost;
}

async function findDo(context: BookingContext, push: CourierPushRow): Promise<DeliveryOrderRow | null> {
  const { inCompany, companyId } = context;
  const find = () => inCompany((db) => findDoOfOrder(db, companyId, { courier: push.courier, orderRef: push.orderRef }));
  const row = await find();
  if (row !== null && row.trackingNo !== null) return row;
  if (row !== null) await finish(context, row.id);
  return (row === null ? null : await find()) ?? takeLostOrder(context, push);
}

/**
 * Works on one message of the courier's webhook (D5): saves the status and the fee, tells the ERP what it means and rings the bell for a problem or a high fee.
 * False when it must be tried again: someone is working on the DO, or the TMS does not know yet that this order was made.
 * Once the status is saved the message is done. What the ERP has not heard then is finished by the timer (D19).
 */
export async function workOnPush(context: BookingContext, pushId: string): Promise<boolean> {
  const { inCompany, companyId } = context;
  const push = await inCompany((db) => findOpenPush(db, companyId, pushId));
  if (push === null) return true;
  const row = await findDo(context, push);
  if (row !== null && row.trackingNo === null) return false;
  if (row?.trackingNo !== push.trackingNo) {
    console.error({ event: 'push-of-no-parcel', orderRef: push.orderRef, trackingNo: push.trackingNo });
    await inCompany((db) => markPushProcessed(db, companyId, pushId));
    return true;
  }
  if (!(await saveStatus(context, push, row))) return false;
  await finish(context, row.id);
  await ringStatusBells(context, [row.id]);
  await ringHighFeeBells(context, [row.id]);
  return true;
}
