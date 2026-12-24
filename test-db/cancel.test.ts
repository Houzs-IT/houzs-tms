import { createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CourierErrorKind, Outcome } from '../src/courier/courier';
import { FakeCourier } from '../src/courier/fake/fake-courier';
import worker from '../src/index';
import { COMPANY_2990, HOUZS } from '../test/auth/passes';
import { DO_1, HYPERDRIVE, STAGING, TRACKING_NO, addCourierOrder, addDraft, addUncertain, book, call, erpWith, noAnswer, owner, queue, resetTables, savedDo, type Erp } from './booking-helpers';

const REASON = 'The customer changed the address.';
const NOT_SURE = 'SPX has not confirmed the cancel yet. The TMS will try again by itself.';
const NOT_IN_ERP = 'The courier order is cancelled, but the ERP is not updated yet. The TMS will try again by itself.';
const COLLECTED = 'This parcel was not cancelled. SPX has already collected it.';
const REFUSED = 'This parcel was not cancelled. SPX could not cancel its order. Only a parcel still waiting for pickup can be cancelled.';
const ORDER = { courier_code: 'FAKE', courier_order_ref: 'DO-1', courier_tracking_no: TRACKING_NO, courier_status: 'BOOKED' };
const BOOKED = { ...ORDER, status: 'LOADED' };
const NOT_ASKED = { courier_cancelled_by: null, courier_cancel_reason: null, courier_cancelled_at: null };
const CANCEL_PATH = `/delivery-orders/${DO_1}/cancel`;

const cancel = (erp: Erp, options: { reason?: string; doId?: string; companyId?: number; capabilities?: string[] } = {}) =>
  call('POST', '/parcels/cancel', { erp, body: { doId: options.doId ?? DO_1, reason: options.reason ?? REASON }, companyId: options.companyId ?? HOUZS.id, capabilities: options.capabilities ?? ['scm.access', 'scm.do.courier_manage'] });

const runTimer = (erp: Erp) =>
  worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: new Date() }), { ...env, HYPERDRIVE, ...STAGING, COMPANIES: [HOUZS], BOOKING_QUEUE: queue, ...erp.bindings });

const addStatus = (statusCode: string) => owner`UPDATE tms.fake_courier_orders SET history = history || ${owner.json([{ statusCode, occurredAt: '2026-12-22T02:00:00.000Z' }])}`;

const loseReply = () =>
  vi.spyOn(FakeCourier.prototype, 'cancelOrders').mockImplementationOnce((ids) =>
    Promise.resolve(ids.map((id) => ({ id, result: { outcome: Outcome.NOT_SURE, failure: { kind: CourierErrorKind.SYSTEM, message: 'x', rawCode: null, rawReply: null } } }))),
  );

const courierIsCancelled = async () => {
  const [order] = await owner`SELECT history FROM tms.fake_courier_orders`;
  return JSON.stringify(order?.['history']).includes('CANCELLED');
};

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await resetTables();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /api/tms/parcels/{doId}/cancel', () => {
  it('cancels at the courier first, then the DO, and records who, when and why', async () => {
    await addDraft(DO_1, BOOKED);
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    let wasCancelledFirst = false;
    const erp = erpWith({});
    const atCourier = vi.spyOn(FakeCourier.prototype, 'cancelOrders');
    erp.rules.cancel = () => {
      wasCancelledFirst = atCourier.mock.calls.length === 1;
      return null;
    };
    expect(await cancel(erp)).toEqual({ status: 200, json: { doId: DO_1, doNumber: 'DO-1', result: 'CANCELLED', message: null } });
    expect(wasCancelledFirst).toBe(true);
    expect(erp.calls).toMatchObject([{ path: CANCEL_PATH, body: { reason: REASON }, actingUser: '42' }]);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_status: 'CANCELLED', courier_cancel_reason: REASON, courier_cancelled_by: '42', courier_last_error_kind: null });
    expect((await savedDo(DO_1))['courier_cancelled_at']).not.toBeNull();
    expect(await courierIsCancelled()).toBe(true);
  });

  it('cancels an order that was just booked', async () => {
    await addDraft(DO_1, {});
    const erp = erpWith({});
    await book(erp, [DO_1]);
    expect((await cancel(erp)).json).toMatchObject({ result: 'CANCELLED' });
  });

  it('cancels a packed parcel, and one the ERP has not confirmed', async () => {
    await addDraft(DO_1, { ...ORDER, courier_status: 'PACKED', courier_last_error_kind: 'SYSTEM', courier_last_error_msg: 'x' });
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    const erp = erpWith({});
    expect((await cancel(erp)).json).toMatchObject({ result: 'CANCELLED' });
    expect(erp.pathsCalled()).toEqual([CANCEL_PATH]);
  });

  it('answers the same when it is pressed twice, and keeps the first reason', async () => {
    await addDraft(DO_1, BOOKED);
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    const erp = erpWith({});
    await cancel(erp);
    expect((await cancel(erp, { reason: 'Again' })).json).toMatchObject({ result: 'CANCELLED', message: null });
    expect(erp.calls).toHaveLength(1);
    expect(await savedDo(DO_1)).toMatchObject({ courier_cancel_reason: REASON });
  });

  it('leaves a collected parcel alone, tells staff, and brings the ERP up to date', async () => {
    await addDraft(DO_1, BOOKED);
    await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKED_UP');
    const erp = erpWith({});
    expect((await cancel(erp)).json).toMatchObject({ result: 'NOT_CANCELLED', message: COLLECTED });
    expect(erp.pathsCalled()).toEqual([`/delivery-orders/${DO_1}/picked-up`]);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_last_error_kind: null, ...NOT_ASKED });
    expect((await cancel(erp)).json).toMatchObject({ result: 'NOT_CANCELLED', message: COLLECTED });
    expect(erp.calls).toHaveLength(1);
  });

  it('leaves the DO as it was when the courier refuses, and says why', async () => {
    await addDraft(DO_1, BOOKED);
    await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKUP_FAILED');
    const erp = erpWith({});
    expect((await cancel(erp)).json).toMatchObject({ result: 'NOT_CANCELLED', message: REFUSED });
    expect(erp.calls).toEqual([]);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_kind: null, ...NOT_ASKED });
  });

  it('says that it was not cancelled also when the ERP does not answer about the pickup', async () => {
    await addDraft(DO_1, BOOKED);
    await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKED_UP');
    const erp = erpWith({ shipped: noAnswer });
    expect((await cancel(erp)).json).toMatchObject({ result: 'NOT_CANCELLED', message: COLLECTED });
    expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_msg: COLLECTED });
  });

  describe('when the reply of the courier is lost', () => {
    beforeEach(async () => {
      await addDraft(DO_1, BOOKED);
      await addCourierOrder('DO-1', 'PENDING_PICKUP');
      loseReply();
    });

    it('is red, and the timer cancels it in the name of the person who asked, without a bell', async () => {
      const erp = erpWith({});
      expect((await cancel(erp)).json).toMatchObject({ result: 'PENDING', message: NOT_SURE });
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_msg: NOT_SURE, courier_cancel_reason: REASON, courier_cancelled_at: null });
      await runTimer(erp);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_status: 'CANCELLED', courier_cancelled_by: '42', courier_cancel_reason: REASON, courier_last_error_kind: null });
      expect(erp.pathsCalled()).toEqual([CANCEL_PATH]);
    });

    it('does not cancel twice when the courier had done it', async () => {
      const erp = erpWith({});
      await cancel(erp);
      await addStatus('CANCELLED');
      const again = vi.spyOn(FakeCourier.prototype, 'cancelOrders');
      again.mockClear();
      await runTimer(erp);
      expect(again).not.toHaveBeenCalled();
      const row = await savedDo(DO_1);
      expect(row).toMatchObject({ status: 'CANCELLED', courier_cancelled_by: '42', courier_last_error_kind: null });
      expect(row['courier_cancelled_at']).not.toBeNull();
      expect(erp.alerts()).toEqual([]);
    });

    it('rings staff when the courier collected it in the meantime, and keeps the text until the bell has rung', async () => {
      const erp = erpWith({ alert: noAnswer });
      await cancel(erp);
      await addStatus('PICKED_UP');
      await runTimer(erp);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_last_error_msg: COLLECTED, ...NOT_ASKED });
      erp.rules.alert = null;
      await runTimer(erp);
      const alert = { kind: 'COURIER_PROBLEM', doId: DO_1, title: 'Parcel DO-1: not cancelled', body: COLLECTED };
      expect(erp.alerts()).toMatchObject([alert, alert]);
      expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null });
    });
  });

  it('stays asked when the run is cut off before the courier answers', async () => {
    await addDraft(DO_1, BOOKED);
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    vi.spyOn(FakeCourier.prototype, 'cancelOrders').mockRejectedValueOnce(new Error('cut off'));
    const erp = erpWith({});
    expect((await cancel(erp)).json).toMatchObject({ result: 'PENDING', message: NOT_SURE });
    await runTimer(erp);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_cancelled_by: '42' });
  });

  it('tells the ERP later when only the ERP does not answer, without a bell', async () => {
    await addDraft(DO_1, BOOKED);
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    const erp = erpWith({ cancel: noAnswer });
    expect((await cancel(erp)).json).toMatchObject({ result: 'PENDING', message: NOT_IN_ERP });
    expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_status: 'CANCELLED', courier_last_error_msg: NOT_IN_ERP });
    erp.rules.cancel = null;
    await runTimer(erp);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_cancelled_by: '42', courier_last_error_kind: null });
    expect(erp.alerts()).toEqual([]);
  });

  it('refuses while someone else works on the parcel, and saves nothing', async () => {
    await addDraft(DO_1, BOOKED);
    await owner`INSERT INTO tms.parcel_turns (company_id, delivery_order_id, holder, expires_at) VALUES (1, ${DO_1}, gen_random_uuid(), now() + interval '1 minute')`;
    expect(await cancel(erpWith({}))).toMatchObject({ status: 409, json: { error: 'parcel_busy' } });
    expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null, ...NOT_ASKED });
  });

  it('sends staff to the ERP for a draft that no courier has', async () => {
    await addDraft(DO_1, {});
    expect(await cancel(erpWith({}))).toMatchObject({ status: 409, json: { error: 'no_courier_order' } });
  });

  it('waits while the courier has not said whether it has the order', async () => {
    await addUncertain(DO_1, { secondsAgo: 10, answeredSecondsAgo: 10 });
    expect(await cancel(erpWith({}))).toMatchObject({ status: 409, json: { error: 'parcel_busy' } });
    expect(await savedDo(DO_1)).toMatchObject(NOT_ASKED);
  });

  it('does not find the parcel of another company, or an id that is no id', async () => {
    await addDraft(DO_1, BOOKED);
    expect(await cancel(erpWith({}), { companyId: COMPANY_2990.id })).toMatchObject({ status: 404, json: { error: 'parcel_not_found' } });
    expect(await cancel(erpWith({}), { doId: 'DO-1' })).toMatchObject({ status: 400, json: { message: 'The delivery order id is not valid.' } });
    expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', ...NOT_ASKED });
  });

  it('needs a reason, and Courier manage', async () => {
    await addDraft(DO_1, BOOKED);
    expect(await cancel(erpWith({}), { reason: '  ' })).toMatchObject({ status: 400, json: { message: 'Say why the parcel is cancelled.' } });
    expect(await cancel(erpWith({}), { reason: 'x'.repeat(501) })).toMatchObject({ status: 400, json: { message: 'The reason can have at most 500 characters.' } });
    expect(await cancel(erpWith({}), { capabilities: ['scm.access', 'scm.do.courier_view'] })).toMatchObject({ status: 403 });
    expect(await savedDo(DO_1)).toMatchObject(NOT_ASKED);
  });
});
