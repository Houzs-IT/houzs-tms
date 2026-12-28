import { bookEach } from '../booking/book-each';
import type { BookingContext } from '../booking/context';
import { CourierStatus } from '../courier/courier';
import { isCollected } from '../courier/status-label';
import { findOpenPush, markPushProcessed, type CourierPushRow } from '../db/courier-pushes';
import { findDoOfOrder, type DeliveryOrderRow } from '../db/courier-orders';
import { releaseTurns, takeTurns } from '../db/parcel-turns';
import { EventSource } from '../db/schema';
import { saveExpectedDelivery, saveLatestStatus, saveStatusEvents } from '../db/status-events';
import { ringStatusBells } from './bells';

const finish = (context: BookingContext, doId: string) => bookEach(context, { newOrder: null, parcels: [{ doId, details: null }] }, null);

async function saveStatus({ inCompany, companyId }: BookingContext, push: CourierPushRow, doId: string): Promise<boolean> {
  const { id, courier, trackingNo, status, statusCode, occurredAt, etaFrom, etaTo, raw } = push;
  const holder = crypto.randomUUID();
  return inCompany(async (db) => {
    if ((await takeTurns(db, companyId, [doId], holder)).length === 0) return false;
    if (statusCode !== null && occurredAt !== null) {
      const needsErp = status === CourierStatus.CANCELLED || isCollected(courier, status, statusCode);
      if (status !== null) await saveLatestStatus(db, companyId, doId, { status, statusCode, statusAt: occurredAt });
      await saveExpectedDelivery(db, companyId, doId, { expected: etaFrom === null || etaTo === null ? null : { from: etaFrom, to: etaTo }, statusAt: occurredAt });
      await saveStatusEvents(db, companyId, { doId, courier, trackingNo, history: [{ status, statusCode, occurredAt, raw }], needsErp, source: EventSource.WEBHOOK });
    }
    await markPushProcessed(db, companyId, id);
    await releaseTurns(db, companyId, [doId], holder);
    return true;
  });
}

async function findDo(context: BookingContext, { courier, orderRef }: CourierPushRow): Promise<DeliveryOrderRow | null> {
  const { inCompany, companyId } = context;
  const find = () => inCompany((db) => findDoOfOrder(db, companyId, { courier, orderRef }));
  const row = await find();
  if (row === null || row.trackingNo !== null) return row;
  await finish(context, row.id);
  return find();
}

/**
 * Works on one message of the courier's webhook (D5): saves the status, tells the ERP what it means and rings the bell for a problem.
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
  if (!(await saveStatus(context, push, row.id))) return false;
  await finish(context, row.id);
  await ringStatusBells(context, [row.id]);
  return true;
}
