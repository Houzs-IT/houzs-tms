import { createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeCourier } from '../src/courier/fake/fake-courier';
import worker from '../src/index';
import { COMPANY_2990, HOUZS } from '../test/auth/passes';
import {
  DETAILS,
  DO_1,
  DO_2,
  DO_3,
  HYPERDRIVE,
  NOT_YET,
  STAGING,
  TRACKING_NO,
  addCourierOrder,
  addDraft,
  addUncertain,
  attempts,
  courierOrders,
  deliver,
  erpWith,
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
const WITH_TRACKING = { courier_code: 'FAKE', courier_order_ref: 'DO-1', courier_tracking_no: TRACKING_NO, courier_status: 'BOOKED' };
const RED = { courier_last_error_kind: 'SYSTEM', courier_last_error_msg: 'x' };

const runTimer = (erp: Erp, settings: object = {}) =>
  worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: new Date() }), { ...env, HYPERDRIVE, ...STAGING, COMPANIES: [HOUZS], BOOKING_QUEUE: queue, ...erp.bindings, ...settings });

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
  await resetTables();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the timed check finishes what stopped half way (D19)', () => {
  it('finds the order after a lost reply, and has the ERP confirm the DO in the name of the TMS', async () => {
    await addUncertain(DO_1, LONG_AGO, { ...RED, courier_last_error_msg: NOT_YET });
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

  it('cancels at the courier and in the ERP when the goods are gone, with no person as the one who did it', async () => {
    await addDraft(DO_1, { ...WITH_TRACKING, ...RED });
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    const refusal = { error: 'over_remaining', message: 'SO-1 has no Pillow left to deliver.' };
    await runTimer(erpWith({ confirm: (doIds) => Response.json({ deliveryOrders: doIds.map((doId) => ({ doId, confirmed: false, refusal })) }) }));
    expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_status: 'CANCELLED', courier_cancelled_by: null, courier_cancel_reason: refusal.message });
  });

  it('asks nothing about parcels that are finished, that are plain drafts, or that only a person can solve', async () => {
    await addDraft(DO_1, { ...WITH_TRACKING, status: 'LOADED' });
    await addDraft(DO_2, { courier_last_error_kind: 'DATA', courier_last_error_msg: 'x' });
    await addDraft(DO_3, { ...WITH_TRACKING, courier_order_ref: 'DO-3', courier_tracking_no: 'TEST000000000003', status: 'CANCELLED', courier_status: 'IN_TRANSIT', ...RED });
    const find = vi.spyOn(FakeCourier.prototype, 'findOrders');
    const cancel = vi.spyOn(FakeCourier.prototype, 'cancelOrders');
    const erp = erpWith({});
    await runTimer(erp);
    expect([find.mock.calls, cancel.mock.calls, erp.calls]).toEqual([[], [], []]);
  });

  it('leaves a DO that someone is working on for the next run', async () => {
    await addDraft(DO_1, { ...WITH_TRACKING, ...RED });
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    await owner`INSERT INTO tms.parcel_turns (company_id, delivery_order_id, holder, expires_at) VALUES (1, ${DO_1}, gen_random_uuid(), now() + interval '1 minute')`;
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
    const idOf = (n: number) => `7f1c2a3e-0000-4000-8000-${String(n).padStart(12, '0')}`;
    for (let n = 0; n <= 100; n += 1) await addDraft(idOf(n), { ...WITH_TRACKING, do_number: `DO-${String(n)}`, courier_order_ref: `DO-${String(n)}`, courier_tracking_no: `TEST-${String(n)}`, ...RED });
    const find = vi.spyOn(FakeCourier.prototype, 'findOrders');
    await runTimer(erpWith({}));
    expect(find.mock.calls.map(([, ids]) => ids.length)).toEqual([100, 1]);
  });

  it('logs a parcel that fails each time, and still finishes the ones beside it', async () => {
    const second = 'TEST000000000002';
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
    expect(log).toHaveBeenLastCalledWith(expect.objectContaining({ event: 'timed-check-failed', company: 'HOUZS', reason: 'cannot be read' }));
    expect(await owner`SELECT 1 FROM tms.parcel_turns`).toHaveLength(0);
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
      { doId: DO_1, result: 'NOT_CONFIRMED', error: { message: 'This parcel was booked again after this. Please check the later booking.' } },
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

  it('starts the others when one cannot be started', async () => {
    await addDraft(DO_1, {});
    await addDraft(DO_2, {});
    const broken = await pressAndLose([DO_1], 20);
    const good = await pressAndLose([DO_2], 18);
    await owner`UPDATE tms.booking_jobs SET request = '{}' WHERE id = ${broken.jobId}`;
    await runTimer(erpWith({ confirm: noAnswer }));
    expect(queued).toEqual([good.message]);
  });
});
