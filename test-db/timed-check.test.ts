import { createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeCourier } from '../src/courier/fake/fake-courier';
import worker from '../src/index';
import { COMPANY_2990, HOUZS } from '../test/auth/passes';
import {
  BEING_BOOKED,
  DETAILS,
  DO_1,
  DO_2,
  DO_3,
  HYPERDRIVE,
  NOT_YET,
  STAGING,
  WATCHED,
  TRACKING_NO,
  addAttempt,
  addCourierOrder,
  addDraft,
  addManyDrafts,
  addUncertain,
  attempts,
  courierOrders,
  deliver,
  erpWith,
  finishOnly,
  fullQueue,
  jobOf,
  messageOf,
  noAnswer,
  owner,
  pressBook,
  queue,
  queued,
  resetTables,
  savedDo,
  type Erp,
} from './booking-helpers';

const LONG_AGO = { secondsAgo: 900, answeredSecondsAgo: 900 };
const slotOn = (day: string) => ({ start: `2026-12-${day}T01:00:00.000Z`, end: `2026-12-${day}T10:00:00.000Z` });
const sentFor = (day: string) => ({ ...DETAILS, orderRef: 'DO-1', pickupSlot: slotOn(day) });
const PICKUP = { courier_pickup_slot_start: slotOn('25').start, courier_pickup_slot_end: slotOn('25').end };
const WITH_TRACKING = { courier_code: 'FAKE', courier_order_ref: 'DO-1', courier_tracking_no: TRACKING_NO, courier_status: 'BOOKED', ...PICKUP };
const RED = { courier_last_error_kind: 'SYSTEM', courier_last_error_msg: 'x' };
const NO_PILLOW = 'SO-1 has no Pillow left to deliver.';
const CONTACT_COURIER = 'This delivery order is cancelled, but the courier has already collected the parcel. Please contact the courier.';
const BOOKED_AGAIN = 'This parcel was booked again after this. Please check the later booking.';
const CANCELLED_ALERT = {
  kind: 'COURIER_PROBLEM',
  doId: DO_1,
  title: 'Parcel DO-1: cancelled',
  body: `${NO_PILLOW} The TMS cancelled this parcel by itself.`,
  dedupeKey: `COURIER_PROBLEM:${DO_1}:CANCELLED`,
};

const rungForNobody = () => Response.json({ sent: false, alreadySent: false });

const goodsGone = (doIds: string[]) => Response.json({ deliveryOrders: doIds.map((doId) => ({ doId, confirmed: false, refusal: { error: 'over_remaining', message: NO_PILLOW } })) });

const runTimer = (erp: Erp, settings: object = {}) =>
  worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: new Date() }), { ...env, HYPERDRIVE, ...STAGING, COMPANIES: [WATCHED], BOOKING_QUEUE: queue, ...erp.bindings, ...settings });

const checkedJustNow = () => owner`INSERT INTO tms.settings (company_id, last_status_check_at) VALUES (1, now())`;

const takeTurn = (doId: string) => owner`INSERT INTO tms.parcel_turns (company_id, delivery_order_id, holder, expires_at) VALUES (1, ${doId}, gen_random_uuid(), now() + interval '1 minute')`;

const makeOlder = (jobId: string, minutes: number) => owner`UPDATE tms.booking_jobs SET created_at = now() - make_interval(mins => ${minutes}) WHERE id = ${jobId}`;

async function pressAndLose(doIds: string[], minutesAgo: number, details: object | null = null) {
  const { job } = await pressBook(erpWith({}), doIds, { details, settings: {} });
  await makeOlder(job.jobId, minutesAgo);
  const message = messageOf(job);
  queued.length = 0;
  return { ...job, message };
}

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  await resetTables();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the timed check finishes what stopped half way (D19)', () => {
  it('finds the order after a lost reply, and has the ERP confirm the DO in the name of the TMS', async () => {
    await addUncertain(DO_1, { ...LONG_AGO, request: sentFor('25') }, { ...RED, courier_last_error_msg: NOT_YET });
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    const erp = erpWith({});
    await runTimer(erp);
    expect(erp.calls).toMatchObject([{ path: '/delivery-orders/postage-confirmed', body: { doIds: [DO_1] }, actingUser: 'system:cron' }]);
    expect(await owner`SELECT source FROM tms.courier_status_events`).toEqual([{ source: 'HOURLY_CHECK' }]);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_tracking_no: TRACKING_NO, courier_last_error_kind: null });
  });

  it('opens the draft again and asks staff for a slot when the courier has no order, and makes none itself', async () => {
    await addUncertain(DO_1, LONG_AGO);
    const erp = erpWith({});
    await runTimer(erp);
    expect(await savedDo(DO_1)).toMatchObject({
      status: 'DRAFT',
      courier_order_ref: null,
      courier_last_error_kind: 'DATA',
      courier_last_error_msg: 'The courier has no order for this parcel. Pick a pickup slot and book it again.',
    });
    expect([erp.calls, await courierOrders(), await attempts()]).toMatchObject([[], [], [{}]]);
  });

  it('tells the ERP what it missed: a new order, a collected parcel and a status that is still open', async () => {
    await addDraft(DO_1, { ...WITH_TRACKING, ...RED });
    await addDraft(DO_2, { ...WITH_TRACKING, courier_order_ref: 'DO-2', courier_tracking_no: 'TEST000000000002', status: 'LOADED', ...RED });
    await addDraft(DO_3, { ...WITH_TRACKING, courier_order_ref: 'DO-3', courier_tracking_no: 'TEST000000000003', status: 'LOADED' });
    await owner`INSERT INTO tms.courier_status_events (company_id, delivery_order_id, courier_code, tracking_no, status_code, courier_status, occurred_at, received_at, source, raw)
      VALUES (1, ${DO_3}, 'FAKE', 'TEST000000000003', 'PICKED_UP', 'IN_TRANSIT', '2026-12-21T01:00:00Z', now(), 'MANUAL', '{}')`;
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    await owner`INSERT INTO tms.fake_courier_orders SELECT * FROM jsonb_populate_recordset(null::tms.fake_courier_orders, (
      SELECT jsonb_agg(to_jsonb(o) || jsonb_build_object('id', gen_random_uuid(), 'order_ref', 'DO-' || n, 'tracking_no', 'TEST00000000000' || n,
        'history', o.history || '[{"statusCode": "PICKED_UP", "occurredAt": "2026-12-21T01:00:00.000Z"}]'::jsonb)) FROM tms.fake_courier_orders o, generate_series(2, 3) n))`;
    const erp = erpWith({});
    await runTimer(erp);
    expect(erp.pathsCalled().toSorted()).toEqual([`/delivery-orders/${DO_2}/picked-up`, `/delivery-orders/${DO_3}/picked-up`, '/delivery-orders/postage-confirmed']);
    expect(await Promise.all([DO_1, DO_2, DO_3].map(savedDo))).toMatchObject([
      { status: 'LOADED', courier_last_error_kind: null },
      { status: 'IN_TRANSIT', courier_last_error_kind: null },
      { status: 'IN_TRANSIT', courier_last_error_kind: null },
    ]);
  });

  it('cancels at the courier and in the ERP when the goods are gone, with no person as the one who did it, and rings staff with the reason', async () => {
    await addDraft(DO_1, { ...WITH_TRACKING, ...RED });
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    const erp = erpWith({ confirm: goodsGone });
    await runTimer(erp);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_status: 'CANCELLED', courier_cancelled_by: null, courier_cancel_reason: NO_PILLOW, courier_last_error_kind: null });
    expect(erp.alerts()).toEqual([CANCELLED_ALERT]);
    await runTimer(erp);
    expect(erp.alerts()).toHaveLength(1);
  });

  it('rings again in the next run when the ERP did not take the news of a cancelled parcel', async () => {
    await addDraft(DO_1, { ...WITH_TRACKING, ...RED });
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    const erp = erpWith({ confirm: goodsGone, alert: noAnswer });
    await runTimer(erp);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_last_error_msg: NO_PILLOW });
    erp.rules.alert = null;
    await runTimer(erp);
    expect(erp.alerts()).toEqual([CANCELLED_ALERT, CANCELLED_ALERT]);
    expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null });
  });

  it('keeps the reason on a cancelled DO while the bell reaches nobody', async () => {
    await addDraft(DO_1, { ...WITH_TRACKING, ...RED });
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    const erp = erpWith({ confirm: goodsGone, alert: rungForNobody });
    await runTimer(erp);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_last_error_msg: NO_PILLOW });
    erp.rules.alert = null;
    await runTimer(erp);
    expect(erp.alerts()).toEqual([CANCELLED_ALERT, CANCELLED_ALERT]);
    expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null });
  });

  it('rings nobody about a DO that staff cancelled themselves', async () => {
    await addDraft(DO_1, { ...WITH_TRACKING, status: 'CANCELLED', ...RED });
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    const erp = erpWith({});
    await runTimer(erp);
    expect(await savedDo(DO_1)).toMatchObject({ courier_status: 'CANCELLED', courier_last_error_kind: null });
    expect(erp.calls).toEqual([]);
  });

  describe('when the courier has an earlier order with another pickup day', () => {
    const EARLIER_ORDER_ALERT = {
      kind: 'COURIER_PROBLEM',
      doId: DO_1,
      title: 'Parcel DO-1: check the courier order',
      body: 'SPX already has an order for this parcel. The pickup is on 25 Dec 2026, 09:00 to 18:00. Your choice of 26 Dec 2026, 09:00 to 18:00 was not used.',
      dedupeKey: `COURIER_PROBLEM:${DO_1}:NOT_AS_ASKED`,
    };

    beforeEach(async () => {
      await addUncertain(DO_1, { secondsAgo: 1_200, answeredSecondsAgo: 1_200, request: sentFor('25') }, { courier_length_mm: 300, courier_width_mm: 200, courier_height_mm: 100, ...RED });
      await addAttempt(DO_1, { ...LONG_AGO, request: sentFor('26') });
      await addCourierOrder('DO-1', 'PENDING_PICKUP');
      await owner`UPDATE tms.fake_courier_orders SET pickup_date = '2026-12-25'`;
    });

    it('rings staff with the day that counts', async () => {
      const erp = erpWith({});
      await runTimer(erp);
      expect(erp.alerts()).toEqual([EARLIER_ORDER_ALERT]);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_kind: null });
    });

    it('keeps the row red with that text until the bell has rung', async () => {
      const erp = erpWith({ alert: noAnswer });
      await runTimer(erp);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_msg: EARLIER_ORDER_ALERT.body });
      erp.rules.alert = null;
      await runTimer(erp);
      expect(erp.alerts()).toEqual([EARLIER_ORDER_ALERT, EARLIER_ORDER_ALERT]);
      expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null });
    });

    it('keeps that text when the ERP does not answer at all in the next run', async () => {
      const erp = erpWith({ alert: noAnswer });
      await runTimer(erp);
      erp.rules.confirm = noAnswer;
      await runTimer(erp);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_msg: EARLIER_ORDER_ALERT.body });
      expect(await finishOnly(erp, [DO_1], {})).toMatchObject([{ result: 'BOOKED', note: EARLIER_ORDER_ALERT.body }]);
    });

    it('keeps that text too when the parcel is collected and the ERP does not answer', async () => {
      const erp = erpWith({ alert: noAnswer, shipped: noAnswer });
      await runTimer(erp);
      await owner`UPDATE tms.fake_courier_orders SET history = history || ${owner.json([{ statusCode: 'PICKED_UP', occurredAt: '2026-12-25T02:00:00.000Z' }])}`;
      await runTimer(erp);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_msg: EARLIER_ORDER_ALERT.body });
      Object.assign(erp.rules, { alert: null, shipped: null });
      await runTimer(erp);
      expect(erp.alerts().at(-1)).toEqual(EARLIER_ORDER_ALERT);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_last_error_kind: null });
    });

    it('says it in the answer and rings nobody when staff finish it themselves', async () => {
      const erp = erpWith({});
      expect(await finishOnly(erp, [DO_1], {})).toMatchObject([{ result: 'BOOKED', note: EARLIER_ORDER_ALERT.body }]);
      expect(erp.alerts()).toEqual([]);
    });
  });

  it('tells staff once to contact the courier about a cancelled DO that was already collected, and then leaves it to them', async () => {
    await addDraft(DO_1, { ...WITH_TRACKING, status: 'CANCELLED', courier_status: 'IN_TRANSIT', ...RED });
    await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKED_UP');
    await runTimer(erpWith({}));
    expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_msg: CONTACT_COURIER });
    const cancel = vi.spyOn(FakeCourier.prototype, 'cancelOrders');
    await runTimer(erpWith({}));
    expect(cancel).not.toHaveBeenCalled();
  });

  it('keeps a draft locked, and so in the next run, when it is cut off before staff are told to pick a slot', async () => {
    await addUncertain(DO_1, LONG_AGO, { ...RED, courier_last_error_msg: NOT_YET });
    await owner`ALTER TABLE scm.delivery_orders ADD CONSTRAINT cut_off CHECK (courier_last_error_kind IS DISTINCT FROM 'DATA')`;
    try {
      await runTimer(erpWith({}));
    } finally {
      await owner`ALTER TABLE scm.delivery_orders DROP CONSTRAINT cut_off`;
    }
    expect(await savedDo(DO_1)).toMatchObject({ courier_order_ref: 'DO-1', courier_last_error_msg: NOT_YET });
    await runTimer(erpWith({}));
    expect(await savedDo(DO_1)).toMatchObject({ courier_order_ref: null, courier_last_error_kind: 'DATA' });
  });

  it('leaves the reason of a refusal that staff got while the run was on its way', async () => {
    const reason = 'Customer phone number is not a valid Malaysian number.';
    const last = (await addManyDrafts(101, (n) => ({ courier_code: 'FAKE', courier_order_ref: `DO-${String(n)}`, ...RED }))).at(-1) ?? '';
    vi.spyOn(FakeCourier.prototype, 'findOrders').mockImplementationOnce(async () => {
      await owner`UPDATE scm.delivery_orders SET courier_order_ref = NULL, courier_last_error_kind = 'DATA', courier_last_error_msg = ${reason} WHERE id = ${last}`;
      return [];
    });
    await runTimer(erpWith({}));
    expect(await savedDo(last)).toMatchObject({ courier_last_error_msg: reason });
  });

  it('asks nothing about parcels that are finished, that are plain drafts, or that only a person can solve, until the next status check', async () => {
    await checkedJustNow();
    await addDraft(DO_1, { ...WITH_TRACKING, status: 'LOADED' });
    await addDraft(DO_2, { courier_last_error_kind: 'DATA', courier_last_error_msg: 'x' });
    await addDraft(DO_3, { ...WITH_TRACKING, courier_order_ref: 'DO-3', courier_tracking_no: 'TEST000000000003', status: 'CANCELLED', courier_status: 'IN_TRANSIT', ...RED, courier_last_error_msg: CONTACT_COURIER });
    const find = vi.spyOn(FakeCourier.prototype, 'findOrders');
    const cancel = vi.spyOn(FakeCourier.prototype, 'cancelOrders');
    const erp = erpWith({});
    await runTimer(erp);
    expect([find.mock.calls, cancel.mock.calls, erp.calls]).toEqual([[], [], []]);
  });

  it('leaves a DO that someone is working on for the next run', async () => {
    await addDraft(DO_1, { ...WITH_TRACKING, ...RED });
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    await takeTurn(DO_1);
    const erp = erpWith({});
    await runTimer(erp);
    expect(erp.calls).toEqual([]);
    await owner`DELETE FROM tms.parcel_turns`;
    await runTimer(erp);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_kind: null });
  });

  it('works only for the companies in the list, and not at all when the list is empty', async () => {
    await addDraft(DO_1, { ...WITH_TRACKING, ...RED });
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    const erp = erpWith({});
    await runTimer(erp, { COMPANIES: [] });
    await runTimer(erp, { COMPANIES: [COMPANY_2990] });
    expect(erp.calls).toEqual([]);
    await runTimer(erp, { COMPANIES: [COMPANY_2990, HOUZS] });
    expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED' });
  });

  it('takes at most 100 parcels at a time', async () => {
    await addManyDrafts(101, (n) => ({ courier_code: 'FAKE', courier_order_ref: `DO-${String(n)}`, ...RED }));
    const find = vi.spyOn(FakeCourier.prototype, 'findOrders').mockResolvedValue([]);
    await runTimer(erpWith({}));
    expect(find.mock.calls.map(([, ids]) => ids.length)).toEqual([100, 1]);
  });

  it('logs a parcel that fails each time, and still finishes the ones beside it', async () => {
    const second = 'TEST000000000002';
    await checkedJustNow();
    await addDraft(DO_1, { ...WITH_TRACKING, ...RED });
    await addDraft(DO_2, { ...WITH_TRACKING, courier_order_ref: 'DO-2', courier_tracking_no: second, ...RED });
    await addCourierOrder('DO-2', 'PENDING_PICKUP');
    await owner`UPDATE tms.fake_courier_orders SET tracking_no = ${second}`;
    const problem = new Error('cannot be read');
    const find = vi.spyOn(FakeCourier.prototype, 'findOrders').mockRejectedValueOnce(problem).mockRejectedValueOnce(problem);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await runTimer(erpWith({}));
    expect(await Promise.all([DO_1, DO_2].map(savedDo))).toMatchObject([{ status: 'DRAFT', courier_last_error_kind: 'SYSTEM' }, { status: 'LOADED', courier_last_error_kind: null }]);
    expect(find.mock.calls.map(([, ids]) => ids)).toEqual([[TRACKING_NO, second], [TRACKING_NO], [second]]);
    expect(log).toHaveBeenLastCalledWith(expect.objectContaining({ event: 'booking-failed', company: 'HOUZS', parcels: 1, reason: 'cannot be read' }));
    expect(await owner`SELECT 1 FROM tms.parcel_turns`).toHaveLength(0);
  });

  it('tells IT the first time it cannot finish a DO, with one key for each DO', async () => {
    await addDraft(DO_1, { ...WITH_TRACKING, ...RED });
    await addDraft(DO_2, { ...WITH_TRACKING, courier_order_ref: 'DO-2', courier_tracking_no: 'TEST000000000002', ...RED });
    vi.spyOn(FakeCourier.prototype, 'findOrders').mockRejectedValue(new Error('cannot be read'));
    const erp = erpWith({});
    await runTimer(erp);
    const alertOf = (doNumber: string, doId: string) => ({
      kind: 'CREATE_FAILED',
      title: `Parcel ${doNumber} cannot be finished`,
      body: `The courier may have an order for ${doNumber}, but the TMS fails each time it tries to finish it. It tries again every 15 minutes. The error is in the TMS log.`,
      dedupeKey: `CREATE_FAILED:1:FINISH:${doId}`,
    });
    expect(erp.alerts()).toEqual([alertOf('DO-1', DO_1), alertOf('DO-2', DO_2)]);
  });

  it('says so when a connection is not set up', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await runTimer(erpWith({}), { HYPERDRIVE: undefined });
    expect(log.mock.calls).toEqual([[{ event: 'timed-check-not-set-up', company: 'HOUZS', missing: 'database_not_configured' }]]);
  });
});

describe('the timed check starts a lost booking again (D19)', () => {
  it('puts it back in the queue in the name of who pressed, and the booking is then done', async () => {
    await addDraft(DO_1, {});
    const { jobId, message } = await pressAndLose([DO_1], 16);
    const erp = erpWith({});
    await runTimer(erp);
    expect([queued, erp.calls]).toEqual([[message], []]);
    await deliver(message, erp, {});
    expect(await jobOf(jobId)).toMatchObject({ finishedAt: expect.any(String) as unknown, parcels: [{ doId: DO_1, result: 'BOOKED' }] });
    expect(await attempts()).toMatchObject([{ attempted_by: '42', outcome: 'OK' }]);
    queued.length = 0;
    await runTimer(erp);
    expect(queued).toEqual([]);
  });

  it('leaves a booking alone that the queue can still be working on', async () => {
    await addDraft(DO_1, {});
    await pressAndLose([DO_1], 14);
    await runTimer(erpWith({}));
    expect(queued).toEqual([]);
  });

  it('does the booking itself when the queue does not take it', async () => {
    await addDraft(DO_1, {});
    const { jobId } = await pressAndLose([DO_1], 16);
    await runTimer(erpWith({}), { BOOKING_QUEUE: fullQueue });
    expect(await jobOf(jobId)).toMatchObject({ parcels: [{ result: 'BOOKED' }] });
  });

  it('never books with old details after staff booked the parcel again', async () => {
    await addDraft(DO_1, {});
    await addDraft(DO_2, {});
    const lost = await pressAndLose([DO_1, DO_2], 20, { ...DETAILS, weightG: 900 });
    const later = await pressAndLose([DO_1], 18, { ...DETAILS, weightG: 99_000 });
    await deliver(later.message, erpWith({}), {});
    expect((await jobOf(later.jobId)).parcels).toMatchObject([{ result: 'FAILED' }]);
    await runTimer(erpWith({}));
    expect(queued).toEqual([lost.message]);
    await deliver(lost.message, erpWith({}), {});
    expect((await jobOf(lost.jobId)).parcels).toMatchObject([
      { doId: DO_1, result: 'NOT_CONFIRMED', error: { message: BOOKED_AGAIN } },
      { doId: DO_2, result: 'BOOKED' },
    ]);
    expect((await courierOrders()).map((order) => order['order_ref'] as string)).toEqual(['DO-2']);
    expect(await savedDo(DO_1)).toMatchObject({ courier_weight_g: 99_000, courier_tracking_no: null });
  });

  it('does not count "Try again now" as a new booking, because it makes no order', async () => {
    await addDraft(DO_1, {});
    const lost = await pressAndLose([DO_1], 20);
    await pressBook(erpWith({}), [DO_1], { details: null, settings: {}, newOrder: { courier: null, pickupSlot: null } });
    queued.length = 0;
    await runTimer(erpWith({}));
    expect(queued).toEqual([lost.message]);
  });

  it('lets the later booking win also when it comes after the lost one was put back in the queue', async () => {
    await addDraft(DO_1, {});
    const lost = await pressAndLose([DO_1], 20, { ...DETAILS, weightG: 900 });
    await runTimer(erpWith({}));
    expect(queued).toEqual([lost.message]);
    const later = await pressAndLose([DO_1], 1, { ...DETAILS, weightG: 99_000 });
    await deliver(later.message, erpWith({}), {});
    await deliver(lost.message, erpWith({}), {});
    expect((await jobOf(lost.jobId)).parcels).toMatchObject([{ result: 'NOT_CONFIRMED', error: { message: BOOKED_AGAIN } }]);
    expect(await courierOrders()).toEqual([]);
  });

  it('rings staff about what a lost booking ended in, because nobody waits for its answer', async () => {
    await addDraft(DO_1, {});
    const { jobId, message } = await pressAndLose([DO_1], 16);
    const erp = erpWith({ confirm: goodsGone });
    await deliver(message, erp, {});
    expect(await jobOf(jobId)).toMatchObject({ parcels: [{ result: 'CANCELLED', error: { message: NO_PILLOW } }] });
    expect(erp.alerts()).toEqual([CANCELLED_ALERT]);
  });

  it('puts the reason on the DO when the courier was switched off in the meantime', async () => {
    await addDraft(DO_1, {});
    const { message } = await pressAndLose([DO_1], 16);
    await deliver(message, erpWith({}), { ACTIVE_COURIERS: {} });
    expect(await savedDo(DO_1)).toMatchObject({ status: 'DRAFT', courier_last_error_kind: 'SYSTEM', courier_last_error_msg: 'Courier is not available yet, please contact IT.' });
  });

  it('rings staff when the booking was cut off after the cancel and before its answer was saved', async () => {
    await addDraft(DO_1, {});
    const { jobId, message } = await pressAndLose([DO_1], 1);
    const erp = erpWith({ confirm: goodsGone });
    await owner`ALTER TABLE tms.booking_jobs ADD CONSTRAINT cut_off CHECK (results IS NULL)`;
    await deliver(message, erp, {});
    await owner`ALTER TABLE tms.booking_jobs DROP CONSTRAINT cut_off`;
    expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_last_error_msg: NO_PILLOW });
    await makeOlder(jobId, 16);
    await deliver(message, erp, {});
    await runTimer(erp);
    expect(erp.alerts()).toEqual([CANCELLED_ALERT]);
    expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null });
  });

  it('sends no parcel to the courier again when only the bell about another one breaks, and rings that one in the next run', async () => {
    await addDraft(DO_1, {});
    await addDraft(DO_2, { postcode: '00002' });
    const { jobId, message } = await pressAndLose([DO_1, DO_2], 16);
    const erp = erpWith({ confirm: goodsGone });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await owner`ALTER TABLE scm.delivery_orders ADD CONSTRAINT cut_off CHECK (status <> 'CANCELLED' OR courier_last_error_kind IS NOT NULL)`;
    try {
      await deliver(message, erp, {});
    } finally {
      await owner`ALTER TABLE scm.delivery_orders DROP CONSTRAINT cut_off`;
    }
    expect(await owner`SELECT 1 FROM tms.courier_create_attempts WHERE delivery_order_id = ${DO_2}`).toHaveLength(1);
    expect(await jobOf(jobId)).toMatchObject({ finishedAt: expect.any(String) as unknown, parcels: [{ result: 'CANCELLED' }, { result: 'FAILED' }] });
    expect(log.mock.calls).toMatchObject([[{ event: 'bell-not-finished', deliveryOrder: 'DO-1' }]]);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_last_error_msg: NO_PILLOW });
    await runTimer(erp);
    expect(erp.alerts().filter((alert) => (alert as { kind: string }).kind === 'COURIER_PROBLEM')).toEqual([CANCELLED_ALERT, CANCELLED_ALERT]);
    expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null });
  });

  describe('when the screen stops asking after 10 minutes', () => {
    const passTwoMinutes = () => {
      const now = Date.now() + 2 * 60_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
    };

    const endedAfter = async (minutes: number, confirm: (doIds: string[]) => Response) => {
      await addDraft(DO_1, {});
      const { message } = await pressAndLose([DO_1], minutes);
      const erp = erpWith({ confirm });
      await deliver(message, erp, {});
      return erp.alerts();
    };

    it('rings staff about what happens after that', async () => {
      expect(await endedAfter(10, goodsGone)).toEqual([CANCELLED_ALERT]);
    });

    it('rings nobody before that, because staff read it in the answer', async () => {
      expect(await endedAfter(9, goodsGone)).toEqual([]);
    });

    it('rings when the 10 minutes end while the booking runs', async () => {
      const refuseTwoMinutesLater = (doIds: string[]) => {
        passTwoMinutes();
        return goodsGone(doIds);
      };
      expect(await endedAfter(9, refuseTwoMinutesLater)).toEqual([CANCELLED_ALERT]);
    });

    it('rings too about a parcel that was done in time, when the answer of the booking came later', async () => {
      await addDraft(DO_1, {});
      await addDraft(DO_2, {});
      const { message } = await pressAndLose([DO_1, DO_2], 9);
      const cancelled: string[] = [];
      const erp = erpWith({
        confirm: goodsGone,
        cancel: () => {
          cancelled.push('one more');
          if (cancelled.length === 2) passTwoMinutes();
          return null;
        },
      });
      await deliver(message, erp, {});
      expect(erp.alerts()).toMatchObject([CANCELLED_ALERT, { doId: DO_2, title: 'Parcel DO-2: cancelled' }]);
      expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null });
    });
  });

  describe('for a DO that has an order with an earlier pickup day', () => {
    const NOT_AS_ASKED = expect.stringMatching(/^SPX already has an order for this parcel\. The pickup is on 25 Dec 2026, 09:00 to 18:00\. Your choice of .+ was not used\.$/) as unknown;
    const NOT_AS_ASKED_ALERT = { kind: 'COURIER_PROBLEM', dedupeKey: `COURIER_PROBLEM:${DO_1}:NOT_AS_ASKED`, body: NOT_AS_ASKED };
    const orderOfThe25th = async () => {
      await addCourierOrder('DO-1', 'PENDING_PICKUP');
      await owner`UPDATE tms.fake_courier_orders SET pickup_date = '2026-12-25'`;
    };

    it('rings staff too when the DO was finished before the lost booking ran', async () => {
      await addDraft(DO_1, { ...WITH_TRACKING, status: 'LOADED' });
      const { message } = await pressAndLose([DO_1], 16);
      const erp = erpWith({});
      await deliver(message, erp, {});
      expect(erp.alerts()).toMatchObject([NOT_AS_ASKED_ALERT]);
      expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null });
    });

    it('keeps the text until the bell has rung, also when only the lost booking knows the other day', async () => {
      await addUncertain(DO_1, { ...LONG_AGO, request: sentFor('25') }, { ...PICKUP, ...RED });
      await orderOfThe25th();
      const { message } = await pressAndLose([DO_1], 12);
      const erp = erpWith({ alert: noAnswer });
      await deliver(message, erp, {});
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_msg: NOT_AS_ASKED });
      await runTimer(erp);
      expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_msg: NOT_AS_ASKED });
      erp.rules.alert = null;
      await runTimer(erp);
      expect(erp.alerts()).toMatchObject([NOT_AS_ASKED_ALERT, NOT_AS_ASKED_ALERT, NOT_AS_ASKED_ALERT]);
      expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null });
    });

    it('rings nobody again about what staff read in the answer', async () => {
      await addDraft(DO_1, { ...WITH_TRACKING, ...RED });
      await orderOfThe25th();
      const { job } = await pressBook(erpWith({}), [DO_1], { details: null, settings: {} });
      await deliver(messageOf(job), erpWith({ confirm: noAnswer }), {});
      expect((await jobOf(job.jobId)).parcels).toMatchObject([{ result: 'ERP_PENDING', note: NOT_AS_ASKED }]);
      const erp = erpWith({});
      await runTimer(erp);
      expect(erp.alerts()).toEqual([]);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_kind: null });
    });

    it('leaves it to a booking that staff still wait for', async () => {
      await addDraft(DO_1, { ...WITH_TRACKING, ...RED });
      await orderOfThe25th();
      const { message, jobId } = await pressAndLose([DO_1], 5);
      const erp = erpWith({});
      await runTimer(erp);
      await deliver(message, erp, {});
      expect(erp.alerts()).toEqual([]);
      expect((await jobOf(jobId)).parcels).toMatchObject([{ result: 'BOOKED', note: NOT_AS_ASKED }]);
    });

    it('rings staff when their answer did not say it, although the rest of that booking is still open', async () => {
      await addUncertain(DO_1, { ...LONG_AGO, request: sentFor('25') }, { ...PICKUP, ...RED });
      await addDraft(DO_2, {});
      const { jobId } = await pressAndLose([DO_1, DO_2], 5);
      await owner`UPDATE tms.booking_jobs SET results = ${owner.json([{ doId: DO_1, result: 'NOT_CONFIRMED', note: null }])} WHERE id = ${jobId}`;
      await orderOfThe25th();
      const erp = erpWith({});
      await runTimer(erp);
      expect(erp.alerts()).toMatchObject([NOT_AS_ASKED_ALERT]);
    });

    it('rings nobody about the order of the last booking itself', async () => {
      await addDraft(DO_1, {});
      const { message } = await pressAndLose([DO_1], 12);
      const down = erpWith({ confirm: noAnswer });
      await deliver(message, down, {});
      const erp = erpWith({});
      await runTimer(erp);
      expect([down.alerts(), erp.alerts()]).toEqual([[], []]);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_kind: null });
    });
  });

  it('books a DO itself when the later booking only said that someone else is booking it', async () => {
    await addDraft(DO_1, {});
    const first = await pressAndLose([DO_1], 6);
    await takeTurn(DO_1);
    const { job } = await pressBook(erpWith({}), [DO_1], { details: null, settings: { BOOKING_QUEUE: fullQueue } });
    expect(job.parcels).toMatchObject([{ result: 'NOT_CONFIRMED', error: { message: BEING_BOOKED } }]);
    await owner`DELETE FROM tms.parcel_turns`;
    await owner`UPDATE scm.delivery_orders SET courier_code = 'FAKE', courier_order_ref = 'DO-1', courier_last_error_kind = 'SYSTEM', courier_last_error_msg = ${NOT_YET}`;
    await addAttempt(DO_1, { secondsAgo: 360, answeredSecondsAgo: null });
    await runTimer(erpWith({}));
    expect(await savedDo(DO_1)).toMatchObject({ courier_order_ref: 'DO-1', courier_last_error_msg: NOT_YET });
    await deliver(first.message, erpWith({}), {});
    expect((await jobOf(first.jobId)).parcels).toMatchObject([{ result: 'BOOKED' }]);
  });

  it('books a DO itself when the later bookings left it to each other and to this one', async () => {
    await addDraft(DO_1, {});
    const first = await pressAndLose([DO_1], 16);
    const second = await pressAndLose([DO_1], 5);
    const third = await pressAndLose([DO_1], 4);
    await deliver(second.message, erpWith({}), {});
    expect((await jobOf(second.jobId)).parcels).toMatchObject([{ error: { message: BOOKED_AGAIN } }]);
    await owner`UPDATE tms.booking_jobs SET results = ${owner.json([{ doId: DO_1, error: { message: BEING_BOOKED } }])}, finished_at = now() WHERE id = ${third.jobId}`;
    expect(await finishOnly(erpWith({}), [DO_1], {})).toMatchObject([{ result: 'NOT_CONFIRMED', error: { message: BEING_BOOKED } }]);
    await deliver(first.message, erpWith({}), {});
    expect((await jobOf(first.jobId)).parcels).toMatchObject([{ result: 'BOOKED' }]);
  });

  describe('when the queue refuses a booking of a DO that is taken', () => {
    const pressAtOnce = (erp: Erp, doIds: string[]) => pressBook(erp, doIds, { details: null, settings: { BOOKING_QUEUE: fullQueue } });

    it('stays open for that DO when the earlier booking has left it to this one, and books it later', async () => {
      await addDraft(DO_1, {});
      await addDraft(DO_2, {});
      const first = await pressAndLose([DO_1], 2);
      await takeTurn(DO_1);
      const firstRunsAgain = async () => {
        await deliver(first.message, erpWith({}), {});
        return null;
      };
      const { job } = await pressAtOnce(erpWith({ confirm: firstRunsAgain }), [DO_1, DO_2]);
      expect((await jobOf(first.jobId)).parcels).toMatchObject([{ error: { message: BOOKED_AGAIN } }]);
      expect(job).toMatchObject({ finishedAt: null, parcels: [{ doId: DO_2, result: 'BOOKED' }] });
      await owner`TRUNCATE tms.parcel_turns`;
      await makeOlder(job.jobId, 16);
      await runTimer(erpWith({}));
      await deliver(messageOf(job), erpWith({}), {});
      expect((await jobOf(job.jobId)).parcels).toMatchObject([{ result: 'BOOKED' }, { result: 'BOOKED' }]);
    });

    it('stays open too when only an older booking is open that will leave it to one that has ended, and books it later with the new details', async () => {
      await addDraft(DO_1, {});
      const first = await pressAndLose([DO_1], 40);
      const second = await pressAndLose([DO_1], 30, { ...DETAILS, weightG: 99_000 });
      await deliver(second.message, erpWith({}), {});
      expect((await jobOf(second.jobId)).parcels).toMatchObject([{ result: 'FAILED' }]);
      await takeTurn(DO_1);
      const { job } = await pressBook(erpWith({}), [DO_1], { details: { ...DETAILS, weightG: 2_000 }, settings: { BOOKING_QUEUE: fullQueue } });
      expect(job).toMatchObject({ finishedAt: null, parcels: [] });
      await owner`TRUNCATE tms.parcel_turns`;
      await makeOlder(job.jobId, 16);
      await runTimer(erpWith({}));
      for (const message of queued) await deliver(message, erpWith({}), {});
      expect((await jobOf(first.jobId)).parcels).toMatchObject([{ error: { message: BOOKED_AGAIN } }]);
      expect((await jobOf(job.jobId)).parcels).toMatchObject([{ result: 'BOOKED' }]);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_weight_g: 2_000, courier_last_error_kind: null });
    });

    it('stays open too when the earlier booking is leaving it to this one at that very moment', async () => {
      await addDraft(DO_1, {});
      await addDraft(DO_2, {});
      const first = await pressAndLose([DO_1], 2);
      await takeTurn(DO_1);
      const asked = Promise.withResolvers<undefined>();
      const mayAnswer = Promise.withResolvers<undefined>();
      const answerLater = async () => {
        asked.resolve(undefined);
        await mayAnswer.promise;
        return noAnswer();
      };
      const pressing = pressAtOnce(erpWith({ confirm: answerLater }), [DO_1, DO_2]);
      await asked.promise;
      const { delivering } = await owner.begin(async (tx) => {
        const untilItWaits = async (work: Promise<unknown>, waiting: number) => {
          const over = new AbortController();
          void work.finally(() => {
            over.abort();
          });
          while (!over.signal.aborted && (await tx`SELECT 1 FROM pg_locks WHERE NOT granted`).length < waiting);
        };
        await tx`SELECT 1 FROM tms.booking_jobs WHERE id = ${first.jobId} FOR UPDATE`;
        const firstRunsAgain = deliver(first.message, erpWith({}), {});
        await untilItWaits(firstRunsAgain, 1);
        mayAnswer.resolve(undefined);
        await untilItWaits(pressing, 2);
        return { delivering: firstRunsAgain };
      });
      await delivering;
      expect((await jobOf(first.jobId)).parcels).toMatchObject([{ error: { message: BOOKED_AGAIN } }]);
      expect((await pressing).job).toMatchObject({ finishedAt: null, parcels: [{ doId: DO_2, result: 'ERP_PENDING' }] });
    });
  });

  describe('a DO whose lost booking will still be done', () => {
    const cutOff = async (minutesAgo: number) => {
      await addDraft(DO_1, {});
      const lost = await pressAndLose([DO_1], minutesAgo);
      await owner`UPDATE scm.delivery_orders SET courier_code = 'FAKE', courier_order_ref = 'DO-1', courier_last_error_kind = 'SYSTEM', courier_last_error_msg = ${NOT_YET}`;
      await addAttempt(DO_1, { secondsAgo: minutesAgo * 60, answeredSecondsAgo: null });
      return lost;
    };

    it('is not given back to staff, and is booked without them', async () => {
      const lost = await cutOff(10);
      await runTimer(erpWith({}));
      expect(await savedDo(DO_1)).toMatchObject({ courier_order_ref: 'DO-1', courier_last_error_msg: NOT_YET });
      await makeOlder(lost.jobId, 16);
      await runTimer(erpWith({}));
      await deliver(lost.message, erpWith({}), {});
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_kind: null });
      expect(await courierOrders()).toHaveLength(1);
    });

    it('is finished at once when the courier has the order', async () => {
      await cutOff(10);
      await addCourierOrder('DO-1', 'PENDING_PICKUP');
      await runTimer(erpWith({}));
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_tracking_no: TRACKING_NO });
    });

    it('does not ask for a slot when staff press "Try again now", locked or not', async () => {
      await cutOff(10);
      expect(await finishOnly(erpWith({}), [DO_1], {})).toMatchObject([{ result: 'NOT_CONFIRMED', error: { message: NOT_YET } }]);
      await owner`UPDATE scm.delivery_orders SET courier_order_ref = NULL, courier_last_error_kind = NULL, courier_last_error_msg = NULL`;
      queued.length = 0;
      expect(await finishOnly(erpWith({}), [DO_1], {})).toMatchObject([{ result: 'NOT_CONFIRMED', error: { message: BEING_BOOKED } }]);
      expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null });
    });

    it('is given back once a later booking of it is done', async () => {
      const lost = await cutOff(14);
      const later = await pressAndLose([DO_1], 13);
      await owner`UPDATE tms.booking_jobs SET results = '[]', finished_at = now() WHERE id = ${later.jobId}`;
      await owner`UPDATE tms.booking_jobs SET results = ${owner.json([{ doId: DO_1 }])} WHERE id = ${later.jobId}`;
      await runTimer(erpWith({}));
      expect((await jobOf(lost.jobId)).finishedAt).toBeNull();
      expect(await savedDo(DO_1)).toMatchObject({ courier_order_ref: null, courier_last_error_kind: 'DATA' });
    });
  });

  it('starts the others when one cannot be started', async () => {
    await addDraft(DO_1, {});
    await addDraft(DO_2, {});
    const broken = await pressAndLose([DO_1], 70);
    const good = await pressAndLose([DO_2], 18);
    await owner`UPDATE tms.booking_jobs SET request = '{}' WHERE id = ${broken.jobId}`;
    await runTimer(erpWith({ confirm: noAnswer }));
    expect(queued).toEqual([good.message]);
  });
});

describe('a booking that fails each time (D19)', () => {
  const COULD_NOT = 'This parcel could not be booked. IT has been told. Please try again later.';

  beforeEach(async () => {
    await owner`ALTER TABLE scm.delivery_orders ADD CONSTRAINT always_fails CHECK (do_number <> 'DO-1' OR status <> 'DRAFT' OR courier_order_ref IS NULL)`;
  });

  afterEach(async () => {
    await owner`ALTER TABLE scm.delivery_orders DROP CONSTRAINT always_fails`;
  });

  const pressTwo = async (minutesAgo: number) => {
    await addDraft(DO_1, {});
    await addDraft(DO_2, {});
    return pressAndLose([DO_1, DO_2], minutesAgo);
  };

  const pressTwoAnd = async (third: string) => {
    await addDraft(DO_1, {});
    await addDraft(DO_2, {});
    return pressAndLose([DO_1, DO_2, third], 0);
  };

  it('does not stop the other parcels of the same press', async () => {
    const { jobId, message } = await pressTwo(0);
    expect((await deliver(message, erpWith({}), {})).retryMessages).toHaveLength(1);
    expect(await jobOf(jobId)).toMatchObject({ finishedAt: null, parcels: [{ doId: DO_2, result: 'BOOKED' }] });
  });

  it('leaves a parcel that staff booked again while the others were being done, with the new details', async () => {
    await addDraft(DO_3, {});
    const first = await pressTwoAnd(DO_3);
    const second: Awaited<ReturnType<typeof pressAndLose>>[] = [];
    const pressAgain = async () => {
      const press = await pressAndLose([DO_3], 0, { ...DETAILS, weightG: 99_000 });
      second.push(press);
      await deliver(press.message, erpWith({}), {});
      return null;
    };
    await deliver(first.message, erpWith({ confirm: pressAgain }), {});
    expect(await Promise.all(second.map(async ({ jobId }) => (await jobOf(jobId)).parcels))).toMatchObject([[{ doId: DO_3, result: 'FAILED' }]]);
    expect(await jobOf(first.jobId)).toMatchObject({
      finishedAt: null,
      parcels: [
        { doId: DO_2, result: 'BOOKED' },
        { doId: DO_3, result: 'NOT_CONFIRMED', error: { message: BOOKED_AGAIN } },
      ],
    });
    expect(await savedDo(DO_3)).toMatchObject({ courier_weight_g: 99_000, courier_order_ref: null, courier_tracking_no: null });
    expect(await owner`SELECT 1 FROM tms.parcel_turns`).toHaveLength(0);
  });

  it('does not do a parcel again that another run of the same booking has answered in the meantime', async () => {
    await addDraft(DO_3, { postcode: '00001' });
    const { jobId, message } = await pressTwoAnd(DO_3);
    const runTwice = async () => {
      await deliver(message, erpWith({}), {});
      return null;
    };
    await deliver(message, erpWith({ confirm: runTwice }), {});
    expect((await jobOf(jobId)).parcels).toMatchObject([
      { doId: DO_2, result: 'BOOKED' },
      { doId: DO_3, result: 'FAILED' },
    ]);
    expect(await owner`SELECT outcome FROM tms.courier_create_attempts WHERE delivery_order_id = ${DO_3}`).toHaveLength(1);
  });

  it('does not hold back the answers of the parcels that are done', async () => {
    await addDraft(DO_3, {});
    const { jobId, message } = await pressTwoAnd(DO_3);
    const answered: unknown[] = [];
    const confirm = async (doIds: string[]) => {
      answered.push((await jobOf(jobId)).parcels);
      return goodsGone(doIds);
    };
    const erp = erpWith({ confirm });
    await deliver(message, erp, {});
    expect(answered).toMatchObject([[], [{ doId: DO_2, result: 'CANCELLED', error: { message: NO_PILLOW } }]]);
    expect(erp.alerts()).toEqual([]);
  });

  it('is given up after an hour: IT is told first, and then the row is red and says so', async () => {
    const { jobId } = await pressTwo(59);
    const erp = erpWith({});
    await runTimer(erp);
    expect([queued.length, erp.alerts()]).toEqual([1, []]);
    await makeOlder(jobId, 60);
    await runTimer(erp);
    expect(erp.alerts()).toEqual([
      {
        kind: 'CREATE_FAILED',
        title: 'Parcels could not be booked',
        body: `The TMS tried for 60 minutes and gave up on DO-1. The error is in the TMS log, under booking job ${jobId}.`,
        dedupeKey: `CREATE_FAILED:1:${jobId}:${DO_1}`,
      },
    ]);
    expect(await jobOf(jobId)).toMatchObject({
      finishedAt: expect.any(String) as unknown,
      parcels: [
        { doId: DO_1, result: 'FAILED', error: { kind: 'SYSTEM', message: COULD_NOT } },
        { doId: DO_2, result: 'BOOKED' },
      ],
    });
    expect(await savedDo(DO_1)).toMatchObject({ status: 'DRAFT', courier_last_error_kind: 'SYSTEM', courier_last_error_msg: COULD_NOT });
    await runTimer(erp);
    expect([queued.length, erp.alerts().length]).toEqual([1, 1]);
  });

  it.each([
    ['did not answer', noAnswer],
    ['had nobody to tell', rungForNobody],
  ])('is not given up before IT could be told, because the ERP %s', async (_why, alert) => {
    const { jobId } = await pressTwo(60);
    const erp = erpWith({ alert });
    await runTimer(erp);
    expect((await jobOf(jobId)).finishedAt).toBeNull();
    expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null });
    erp.rules.alert = null;
    await runTimer(erp);
    expect((await jobOf(jobId)).finishedAt).not.toBeNull();
  });

  it('rings IT for each DO, also when one of them is given up in a later run', async () => {
    const { jobId } = await pressTwo(60);
    await owner`ALTER TABLE scm.delivery_orders DROP CONSTRAINT always_fails`;
    await owner`ALTER TABLE scm.delivery_orders ADD CONSTRAINT always_fails CHECK (courier_order_ref IS NULL)`;
    await takeTurn(DO_2);
    const erp = erpWith({});
    await runTimer(erp);
    await owner`TRUNCATE tms.parcel_turns`;
    await runTimer(erp);
    expect(erp.alerts()).toMatchObject([{ body: expect.stringContaining('gave up on DO-1.') as unknown }, { body: expect.stringContaining('gave up on DO-2.') as unknown }]);
    expect(new Set(erp.alerts().map((alert) => (alert as { dedupeKey: string }).dedupeKey)).size).toBe(2);
    expect((await jobOf(jobId)).finishedAt).not.toBeNull();
  });

  it('answers what the DO is by then when it was booked while IT was being told', async () => {
    const { jobId } = await pressTwo(60);
    const bookedMeanwhile = async () => {
      await owner`UPDATE scm.delivery_orders SET ${owner({ ...WITH_TRACKING, status: 'LOADED' })} WHERE id = ${DO_1}`;
      return Response.json({ sent: true, alreadySent: false });
    };
    await runTimer(erpWith({ alert: bookedMeanwhile }));
    expect((await jobOf(jobId)).parcels[0]).toMatchObject({ doId: DO_1, result: 'BOOKED', trackingNo: TRACKING_NO });
    expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null });
  });

  it('leaves the reason of a booking that staff made while IT was being told', async () => {
    const { jobId } = await pressTwo(60);
    const reason = 'Customer phone number is not a valid Malaysian number.';
    const refusedMeanwhile = async () => {
      await owner`INSERT INTO tms.booking_jobs (company_id, requested_by, request) SELECT company_id, requested_by, request FROM tms.booking_jobs`;
      await owner`UPDATE scm.delivery_orders SET courier_last_error_kind = 'DATA', courier_last_error_msg = ${reason} WHERE id = ${DO_1}`;
      return Response.json({ sent: true, alreadySent: false });
    };
    await runTimer(erpWith({ alert: refusedMeanwhile }));
    expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_msg: reason });
    expect((await jobOf(jobId)).parcels[0]).toMatchObject({ doId: DO_1, result: 'NOT_CONFIRMED', error: { message: BOOKED_AGAIN } });
  });

  it('is given up as well when two parcels break after the courier was asked', async () => {
    await owner`ALTER TABLE scm.delivery_orders DROP CONSTRAINT always_fails`;
    await owner`ALTER TABLE scm.delivery_orders ADD CONSTRAINT always_fails CHECK (courier_last_error_kind IS DISTINCT FROM 'DATA')`;
    await addDraft(DO_1, { postcode: '00001' });
    await addDraft(DO_2, { postcode: '00001' });
    const { jobId } = await pressAndLose([DO_1, DO_2], 60);
    const erp = erpWith({});
    await runTimer(erp);
    expect(erp.alerts()).toMatchObject([{ kind: 'CREATE_FAILED', body: expect.stringContaining('gave up on DO-1, DO-2.') as unknown }]);
    expect(await jobOf(jobId)).toMatchObject({ finishedAt: expect.any(String) as unknown, parcels: [{ result: 'NOT_CONFIRMED' }, { result: 'NOT_CONFIRMED' }] });
  });

  it('is given up after the time the company chose, and only for that company', async () => {
    await owner`INSERT INTO tms.settings (company_id, booking_retry_minutes) VALUES (${COMPANY_2990.id}, 30)`;
    const { jobId } = await pressTwo(30);
    await runTimer(erpWith({}));
    expect((await jobOf(jobId)).finishedAt).toBeNull();
    await owner`INSERT INTO tms.settings (company_id, booking_retry_minutes) VALUES (${HOUZS.id}, 30) ON CONFLICT (company_id) DO UPDATE SET booking_retry_minutes = 30`;
    await runTimer(erpWith({}));
    expect((await jobOf(jobId)).finishedAt).not.toBeNull();
  });

  it('gives a booking that can no longer be read its answer too', async () => {
    const { jobId } = await pressTwo(60);
    await owner`UPDATE tms.booking_jobs SET request = request || '{"courier": "GONE"}'`;
    await runTimer(erpWith({}));
    expect((await jobOf(jobId)).parcels).toMatchObject([{ result: 'FAILED' }, { result: 'FAILED' }]);
  });

  it('names only the parcels that staff did not book again when the booking can no longer be read', async () => {
    const { jobId } = await pressTwo(60);
    await owner`UPDATE tms.booking_jobs SET request = request || '{"courier": "GONE"}'`;
    await pressAndLose([DO_1], 5);
    const erp = erpWith({});
    await runTimer(erp);
    expect(erp.alerts()).toMatchObject([{ body: expect.stringContaining('gave up on DO-2.') as unknown }]);
    expect((await jobOf(jobId)).parcels).toMatchObject([{ doId: DO_1, error: { message: BOOKED_AGAIN } }, { doId: DO_2, result: 'FAILED' }]);
    expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null });
  });

  it('is not given up when its answer is saved and only the bell to staff was cut off', async () => {
    await addDraft(DO_3, {});
    const { jobId } = await pressAndLose([DO_3], 60);
    const losingTheTurn = async () => {
      await owner`TRUNCATE tms.parcel_turns`;
      return Response.json({ sent: true, alreadySent: false });
    };
    const erp = erpWith({ confirm: goodsGone, alert: losingTheTurn });
    await runTimer(erp);
    expect(erp.alerts()).toMatchObject([{ kind: 'COURIER_PROBLEM', doId: DO_3 }]);
    expect(await jobOf(jobId)).toMatchObject({ finishedAt: expect.any(String) as unknown, parcels: [{ result: 'CANCELLED' }] });
    erp.rules.alert = null;
    await runTimer(erp);
    expect(erp.alerts()).toMatchObject([{ kind: 'COURIER_PROBLEM' }, { kind: 'COURIER_PROBLEM' }]);
    expect(await savedDo(DO_3)).toMatchObject({ courier_last_error_kind: null });
  });

  it('is tried once more before it is given up', async () => {
    await addDraft(DO_3, {});
    const { jobId } = await pressAndLose([DO_3], 600);
    const erp = erpWith({});
    await runTimer(erp);
    expect(await jobOf(jobId)).toMatchObject({ parcels: [{ result: 'BOOKED' }] });
    expect(erp.alerts()).toEqual([]);
  });

  it('never says that a parcel is not booked when the courier may have the order', async () => {
    await owner`ALTER TABLE scm.delivery_orders DROP CONSTRAINT always_fails`;
    await owner`ALTER TABLE scm.delivery_orders ADD CONSTRAINT always_fails CHECK (do_number <> 'DO-1' OR courier_tracking_no IS NULL)`;
    const { jobId } = await pressTwo(60);
    await owner`UPDATE scm.delivery_orders SET courier_code = 'FAKE', courier_order_ref = 'DO-1', courier_last_error_kind = 'SYSTEM', courier_last_error_msg = ${NOT_YET} WHERE id = ${DO_1}`;
    await addAttempt(DO_1, LONG_AGO);
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    await runTimer(erpWith({}));
    expect((await jobOf(jobId)).parcels[0]).toMatchObject({ result: 'NOT_CONFIRMED', error: { message: NOT_YET } });
    expect(await savedDo(DO_1)).toMatchObject({ courier_order_ref: 'DO-1', courier_last_error_msg: NOT_YET });
  });
});
