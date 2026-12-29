import { createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CourierErrorKind, Outcome, type CourierFailure } from '../src/courier/courier';
import { FakeCourier } from '../src/courier/fake/fake-courier';
import worker from '../src/index';
import { COMPANY_2990, HOUZS } from '../test/auth/passes';
import { DO_1, DO_2, HYPERDRIVE, KL, STAGING, WATCHED, TRACKING_NO, addAttempt, addCourierOrder, addDraft, addUncertain, book, call, erpWith, noAnswer, owner, problem, queue, resetTables, savedDo, type Erp } from './booking-helpers';

const REASON = 'The customer changed the address.';
const NOT_SURE = 'SPX has not confirmed the cancel yet. The TMS will try again by itself.';
const NOT_IN_ERP = 'The courier order is cancelled, but the ERP is not updated yet. The TMS will try again by itself.';
const HAS_PROBLEM = 'SPX has a problem and cannot cancel this parcel yet. IT has been told. The TMS will try again by itself.';
const ERP_NOT_UPDATED = 'SPX has this order, but the ERP is not updated yet. The TMS will try again by itself.';
const NOT_ACCEPTED = 'SPX has collected this parcel, but the ERP did not accept that. The DO is on hold.';
const OTHER_DAY = 'SPX already has an order for this parcel. The pickup is on 25 Dec 2026, 09:00 to 18:00. Your choice of 26 Dec 2026, 09:00 to 18:00 was not used.';
const notCancelled = (why: string, more = '') => expect.stringMatching(new RegExp(`^This parcel was not cancelled on \\d+ [A-Z][a-z]+ \\d{4}, \\d{2}:\\d{2}\\. ${`${why}${more}`.replaceAll('.', '\\.')}$`)) as string;
const WHY_COLLECTED = 'SPX has already collected it.';
const WHY_REFUSED = 'SPX could not cancel its order. Only a parcel still waiting for pickup can be cancelled.';
const COLLECTED = notCancelled(WHY_COLLECTED);
const REFUSED = notCancelled(WHY_REFUSED);
const slotOn = (day: string) => ({ start: `2026-12-${day}T01:00:00.000Z`, end: `2026-12-${day}T10:00:00.000Z` });
const ORDER = {
  courier_code: 'FAKE',
  courier_order_ref: 'DO-1',
  courier_tracking_no: TRACKING_NO,
  courier_status: 'BOOKED',
  courier_pickup_slot_start: slotOn('25').start,
  courier_pickup_slot_end: slotOn('25').end,
};
const BOOKED = { ...ORDER, status: 'LOADED' };
const NOT_ASKED = { courier_cancelled_by: null, courier_cancel_reason: null, courier_cancelled_at: null };
const CANCEL_PATH = `/delivery-orders/${DO_1}/cancel`;

const cancel = (erp: Erp, options: { reason?: string; doId?: string; companyId?: number; capabilities?: string[] } = {}) =>
  call('POST', '/parcels/cancel', { erp, body: { doId: options.doId ?? DO_1, reason: options.reason ?? REASON }, companyId: options.companyId ?? HOUZS.id, capabilities: options.capabilities ?? ['scm.access', 'scm.do.courier_manage'] });

const runTimer = (erp: Erp) =>
  worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: new Date() }), { ...env, HYPERDRIVE, ...STAGING, COMPANIES: [WATCHED], BOOKING_QUEUE: queue, ...erp.bindings });

const addStatus = (statusCode: string) => owner`UPDATE tms.fake_courier_orders SET history = history || ${owner.json([{ statusCode, occurredAt: '2026-12-22T02:00:00.000Z' }])}`;

const failNextCancel = (failure: CourierFailure, outcome: Outcome.FAILED | Outcome.NOT_SURE) =>
  vi.spyOn(FakeCourier.prototype, 'cancelOrders').mockImplementationOnce((ids) => Promise.resolve(ids.map((id) => ({ id, result: { outcome, failure } }))));

const loseReply = () => failNextCancel({ kind: CourierErrorKind.SYSTEM, message: 'x', rawCode: null, rawReply: null }, Outcome.NOT_SURE);

const breakCourier = (outcome: Outcome.FAILED | Outcome.NOT_SURE = Outcome.FAILED) =>
  failNextCancel({ kind: CourierErrorKind.SYSTEM, message: 'SPX could not cancel this order.', rawCode: '13000', rawReply: { message: 'cancel failed' } }, outcome);

const IT_ALERT = {
  kind: 'CREATE_FAILED',
  title: 'Parcel DO-1 cannot be cancelled',
  body: 'SPX answers with an error when the TMS cancels this parcel. SPX could not cancel this order. (13000: cancel failed) The TMS tries again every 15 minutes, and tells you when SPX has answered.',
  dedupeKey: `CREATE_FAILED:1:CANCEL:${DO_1}`,
};
const answeredAlert = (how: string) => ({ kind: 'CREATE_FAILED', title: 'Parcel DO-1: SPX answers again', body: `SPX has answered the cancel of this parcel. It is ${how}.`, dedupeKey: `CREATE_FAILED:1:CANCEL_ANSWERED:${DO_1}` });

const courierIsCancelled = async () => {
  const [order] = await owner`SELECT history FROM tms.fake_courier_orders`;
  return JSON.stringify(order?.['history']).includes('CANCELLED');
};

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await resetTables();
});

afterEach(() => {
  vi.useRealTimers();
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
    expect((await cancel(erp)).json).toMatchObject({ result: 'NOT_CANCELLED', message: notCancelled(WHY_COLLECTED, `\n${ERP_NOT_UPDATED}`) });
    expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_msg: ERP_NOT_UPDATED });
  });

  describe('when the ERP does not accept that the parcel was collected', () => {
    const shipped = () => problem(409, 'wrong_status', 'The DO is on hold.');

    beforeEach(async () => {
      await addDraft(DO_1, BOOKED);
      await addCourierOrder('DO-1', 'PENDING_PICKUP');
    });

    it('still says that it was not cancelled, and why the ERP refused', async () => {
      await addStatus('PICKED_UP');
      expect((await cancel(erpWith({ shipped }))).json).toMatchObject({ result: 'NOT_CANCELLED', message: notCancelled(WHY_COLLECTED, `\n${NOT_ACCEPTED}`) });
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_msg: NOT_ACCEPTED, ...NOT_ASKED });
    });

    it('rings staff once when nobody waits for the answer, and then keeps only the reason of the ERP', async () => {
      loseReply();
      const erp = erpWith({ shipped });
      await cancel(erp);
      await addStatus('PICKED_UP');
      await runTimer(erp);
      await runTimer(erp);
      expect(erp.alerts()).toMatchObject([{ kind: 'COURIER_PROBLEM', title: 'Parcel DO-1: not cancelled', body: COLLECTED }]);
      expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_msg: NOT_ACCEPTED });
    });
  });

  it('also gives staff what they had not read yet about the order when the courier refuses', async () => {
    await addDraft(DO_1, { ...BOOKED, courier_last_error_kind: 'SYSTEM', courier_last_error_msg: OTHER_DAY });
    const request = { pickupSlot: slotOn('26'), returnWarehouseId: KL, weightG: 1500, lengthMm: null, widthMm: null, heightMm: null, declaredValueSen: 11800 };
    await addAttempt(DO_1, { secondsAgo: 1_200, answeredSecondsAgo: 1_200, request });
    await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKUP_FAILED');
    expect((await cancel(erpWith({}))).json).toMatchObject({ result: 'NOT_CANCELLED', message: notCancelled(WHY_REFUSED, `\n${OTHER_DAY}`) });
    expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null });
  });

  it.each([
    [39, 0],
    [41, 1],
  ])('takes %i seconds to answer and rings %i times, because the screen waits 45 seconds', async (seconds, bells) => {
    await addDraft(DO_1, BOOKED);
    await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKED_UP');
    const later = Date.now() + seconds * 1_000;
    const erp = erpWith({
      shipped: () => {
        vi.spyOn(Date, 'now').mockReturnValue(later);
        return null;
      },
    });
    expect((await cancel(erp)).json).toMatchObject({ result: 'NOT_CANCELLED' });
    expect(erp.alerts()).toHaveLength(bells);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_last_error_kind: null });
  });

  it('rings for each cancel that the courier refuses, also when the parcel has not moved in between', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await addDraft(DO_1, BOOKED);
    await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKUP_FAILED');
    const erp = erpWith({});
    for (const time of ['2026-12-24T07:05:00.000Z', '2026-12-24T07:20:00.000Z']) {
      vi.setSystemTime(new Date(time));
      loseReply();
      await cancel(erp);
      await runTimer(erp);
    }
    const alertAt = (time: string) => ({ title: 'Parcel DO-1: not cancelled', body: `This parcel was not cancelled on 24 Dec 2026, ${time}. ${WHY_REFUSED}`, dedupeKey: `COURIER_PROBLEM:${DO_1}:NOT_CANCELLED:24 Dec 2026, ${time}` });
    expect(erp.alerts()).toMatchObject([alertAt('15:05'), { title: 'Parcel DO-1: Pickup Failed' }, alertAt('15:20')]);
  });

  describe('when the courier answers with an error of its own', () => {
    beforeEach(async () => {
      await addDraft(DO_1, BOOKED);
      await addCourierOrder('DO-1', 'PENDING_PICKUP');
    });

    it.each([Outcome.FAILED, Outcome.NOT_SURE] as const)('tells IT the first time, only logs it after that, and tells IT when it is over (%s)', async (outcome) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const erp = erpWith({});
      breakCourier(outcome);
      expect((await cancel(erp)).json).toMatchObject({ result: 'PENDING', message: HAS_PROBLEM });
      expect(erp.alerts()).toEqual([IT_ALERT]);
      breakCourier(outcome);
      await runTimer(erp);
      expect(erp.alerts()).toEqual([IT_ALERT]);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_msg: HAS_PROBLEM, courier_cancel_reason: REASON, courier_cancelled_at: null });
      const logged = { event: 'courier-cancel-failed', deliveryOrder: 'DO-1', reason: 'SPX could not cancel this order. (13000: cancel failed)' };
      expect(log.mock.calls.filter(([entry]) => (entry as { event: string }).event === logged.event)).toEqual([[logged], [logged]]);
      await runTimer(erp);
      expect(erp.alerts()).toEqual([IT_ALERT, answeredAlert('cancelled')]);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_cancelled_by: '42', courier_last_error_kind: null });
    });

    it('does not say that IT has been told until the bell has rung', async () => {
      const erp = erpWith({ alert: noAnswer });
      breakCourier();
      expect((await cancel(erp)).json).toMatchObject({ result: 'PENDING', message: NOT_SURE });
      erp.rules.alert = null;
      breakCourier();
      await runTimer(erp);
      expect(erp.alerts()).toEqual([IT_ALERT, IT_ALERT]);
      expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_msg: HAS_PROBLEM });
    });

    it('keeps in mind that IT was told when staff press again', async () => {
      const erp = erpWith({});
      breakCourier();
      await cancel(erp);
      loseReply();
      expect((await cancel(erp)).json).toMatchObject({ result: 'PENDING', message: HAS_PROBLEM });
      await runTimer(erp);
      expect(erp.alerts()).toEqual([IT_ALERT, answeredAlert('cancelled')]);
    });

    it('tells IT and staff when the courier then says no', async () => {
      const erp = erpWith({});
      breakCourier();
      await cancel(erp);
      await addStatus('PICKED_UP');
      await runTimer(erp);
      expect(erp.alerts()).toMatchObject([IT_ALERT, answeredAlert('not cancelled'), { kind: 'COURIER_PROBLEM', body: COLLECTED }]);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_last_error_kind: null });
    });

    it('cancels the DO in the ERP also when IT cannot be told that it is over', async () => {
      const erp = erpWith({});
      breakCourier();
      await cancel(erp);
      erp.rules.alert = noAnswer;
      await runTimer(erp);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_last_error_kind: null });
    });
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

  describe('when the ERP does not accept the cancel', () => {
    const HAS_INVOICE = 'This delivery order has a Sales Invoice. Cancel the invoice first.';
    const REFUSED_BY_ERP = `The courier order is cancelled, but the ERP did not accept that. ${HAS_INVOICE}`;
    const refuse = () => problem(409, 'has_downstream', HAS_INVOICE);
    const alert = { kind: 'COURIER_PROBLEM', doId: DO_1, title: 'Parcel DO-1: not cancelled in the ERP', body: REFUSED_BY_ERP, dedupeKey: `COURIER_PROBLEM:${DO_1}:NOT_CANCELLED_IN_ERP` };

    beforeEach(async () => {
      await addDraft(DO_1, BOOKED);
      await addCourierOrder('DO-1', 'PENDING_PICKUP');
    });

    it('says why, and cancels the DO once the ERP takes it', async () => {
      const erp = erpWith({ cancel: refuse });
      expect((await cancel(erp)).json).toMatchObject({ result: 'PENDING', message: REFUSED_BY_ERP });
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_status: 'CANCELLED', courier_last_error_msg: REFUSED_BY_ERP });
      expect(erp.alerts()).toEqual([]);
      erp.rules.cancel = null;
      expect((await cancel(erp)).json).toMatchObject({ result: 'CANCELLED', message: null });
      expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_cancel_reason: REASON, courier_cancelled_by: '42', courier_last_error_kind: null });
    });

    it('rings staff when nobody waits for the answer, and keeps the reason while the ERP does not answer', async () => {
      const erp = erpWith({ cancel: noAnswer });
      await cancel(erp);
      erp.rules.cancel = refuse;
      await runTimer(erp);
      expect(erp.alerts()).toEqual([alert]);
      erp.rules.cancel = noAnswer;
      await runTimer(erp);
      expect(erp.alerts()).toEqual([alert]);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_msg: REFUSED_BY_ERP });
    });
  });

  describe('when the courier cancels a parcel that has left (D19)', () => {
    const HAS_LEFT = 'DO-1 is IN_TRANSIT: the parcel has left, so it cannot be cancelled.';
    const SAID = `The courier order was cancelled. Make a new parcel. The courier order is cancelled, but the ERP did not accept that. ${HAS_LEFT}`;
    const FOR_STAFF = `${SAID} Please contact the courier.`;
    const refuse = () => problem(409, 'wrong_status', HAS_LEFT);
    const timesAsked = (erp: Erp) => erp.pathsCalled().filter((path) => path === CANCEL_PATH).length;

    beforeEach(async () => {
      await addDraft(DO_1, { ...BOOKED, status: 'IN_TRANSIT', courier_status: 'CANCELLED', courier_last_error_kind: 'SYSTEM', courier_last_error_msg: 'x' });
      await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKED_UP', 'CANCELLED');
    });

    it('asks the ERP once, tells staff, and leaves the DO red for them', async () => {
      const erp = erpWith({ cancel: refuse });
      await runTimer(erp);
      await runTimer(erp);
      await runTimer(erp);
      expect([timesAsked(erp), erp.alerts()]).toMatchObject([1, [{ kind: 'COURIER_PROBLEM', doId: DO_1, body: SAID }]]);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_last_error_kind: 'SYSTEM', courier_last_error_msg: FOR_STAFF });
    });

    it('goes on until the bell to staff has rung', async () => {
      const erp = erpWith({ cancel: refuse, alert: noAnswer });
      await runTimer(erp);
      expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_msg: SAID });
      erp.rules.alert = null;
      await runTimer(erp);
      expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_msg: FOR_STAFF });
      await runTimer(erp);
      expect([timesAsked(erp), erp.alerts().length]).toEqual([2, 2]);
    });

    it('still tells the ERP when the courier delivers the parcel after all', async () => {
      const erp = erpWith({ cancel: refuse });
      await runTimer(erp);
      await addStatus('DELIVERED');
      await owner`UPDATE scm.delivery_orders SET courier_status = 'DELIVERED' WHERE id = ${DO_1}`;
      await runTimer(erp);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'DELIVERED', courier_last_error_kind: null });
    });

    it('goes on asking while the parcel has not left, because that reason can go away', async () => {
      await owner`UPDATE scm.delivery_orders SET status = 'LOADED' WHERE id = ${DO_1}`;
      const erp = erpWith({ cancel: refuse });
      await runTimer(erp);
      await runTimer(erp);
      expect([timesAsked(erp), erp.alerts().length]).toEqual([2, 2]);
      erp.rules.cancel = null;
      await runTimer(erp);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED' });
    });
  });

  it('keeps its turns while the ERP is slow to fail one cancel after another', async () => {
    const waiting = { ...BOOKED, courier_status: 'CANCELLED', courier_cancelled_at: '2026-12-24T01:00:00.000Z', courier_cancel_reason: REASON, courier_last_error_kind: 'SYSTEM', courier_last_error_msg: NOT_IN_ERP };
    await addDraft(DO_1, waiting);
    await addDraft(DO_2, { ...waiting, do_number: 'DO-2', courier_order_ref: 'DO-2', courier_tracking_no: 'TEST000000000002' });
    const secondsLeft: number[] = [];
    const slowFailure = async () => {
      const [turn] = await owner`SELECT min(extract(epoch FROM expires_at - now()))::int AS seconds FROM tms.parcel_turns`;
      secondsLeft.push(turn?.['seconds'] as number);
      await owner`UPDATE tms.parcel_turns SET expires_at = now() + interval '20 seconds'`;
      return noAnswer();
    };
    await runTimer(erpWith({ cancel: slowFailure }));
    expect(secondsLeft).toHaveLength(2);
    expect(Math.min(...secondsLeft)).toBeGreaterThan(200);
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
