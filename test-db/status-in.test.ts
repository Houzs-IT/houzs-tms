import { createExecutionContext, createMessageBatch, createScheduledController, getQueueResult } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CourierErrorKind, CourierStatus, Outcome } from '../src/courier/courier';
import { FakeCourier } from '../src/courier/fake/fake-courier';
import { SpxCourier } from '../src/courier/spx/spx-courier';
import { SPX_STATUSES } from '../src/courier/spx/statuses';
import worker, { app } from '../src/index';
import type { StatusMessage } from '../src/statuses/queue';
import { TEST_ACCOUNT, signedPush } from '../test/courier/spx-stand-in';
import { DO_1, DO_2, HYPERDRIVE, STAGING, TRACKING_NO, WATCHED, addCourierOrder, addDraft, erpWith, noAnswer, owner, queue, resetTables, savedDo, type Erp } from './booking-helpers';

const PRODUCTION = {
  HYPERDRIVE,
  COMPANIES: [WATCHED],
  ACTIVE_COURIERS: { HOUZS: ['SPX'] },
  SIMULATED_COURIERS: [],
  SPX_BASE_URL: TEST_ACCOUNT.baseUrl,
  SPX_APP_ID: TEST_ACCOUNT.appId,
  SPX_APP_SECRET: TEST_ACCOUNT.appSecret,
  SPX_USER_ID: String(TEST_ACCOUNT.userId),
  SPX_USER_SECRET: TEST_ACCOUNT.userSecret,
};
const SPX_NO = 'SPXMY000000000001';
const BOOKED = { do_number: 'HC-DO-1', status: 'LOADED', courier_code: 'SPX', courier_order_ref: 'HC-DO-1', courier_tracking_no: SPX_NO, courier_status: 'BOOKED', courier_status_code: '1001', courier_status_at: '2026-12-20T01:00:00Z' };
const secondsAt = (day: number, hour: number) => Date.UTC(2026, 11, day, hour) / 1_000;
const statusOf = (statusCode: string, day = 21, more: object = {}) => ({ order_id: 'HC-DO-1', tracking_no: SPX_NO, status_code: statusCode, timestamp: secondsAt(day, 1), id: '1', ...more });

const sent: StatusMessage[] = [];
const statusQueue = {
  send: (message: StatusMessage) => {
    sent.push(message);
    return Promise.resolve();
  },
};

const history: { status: CourierStatus | null; statusCode: string; occurredAt: Date; raw: object }[] = [];

const push = async (fields: Record<string, unknown>, settings: object = {}, request = signedPush(fields)) => {
  const { headers, body } = request;
  return app.request('/api/tms/webhooks/spx', { method: 'POST', headers, body }, { ...env, ...PRODUCTION, BOOKING_QUEUE: queue, STATUS_QUEUE: statusQueue, ...settings });
};

async function deliver(message: StatusMessage, erp: Erp) {
  const batch = createMessageBatch<StatusMessage>('houzs-tms-status', [{ id: message.pushId, timestamp: Date.now(), attempts: 1, body: message }]);
  await worker.queue(batch, { ...env, ...PRODUCTION, BOOKING_QUEUE: queue, ...erp.bindings });
  return getQueueResult(batch, createExecutionContext());
}

async function receive(erp: Erp, fields: ReturnType<typeof statusOf>) {
  const { status_code: statusCode, timestamp } = fields;
  history.push({ status: SPX_STATUSES.get(statusCode)?.status ?? null, statusCode, occurredAt: new Date(timestamp * 1_000), raw: {} });
  expect((await push(fields)).status).toBe(200);
  const message = sent.at(-1);
  if (message === undefined) throw new Error('nothing was queued');
  return deliver(message, erp);
}

const runTimer = (erp: Erp, settings: object = {}) =>
  worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: new Date() }), { ...env, HYPERDRIVE, ...STAGING, COMPANIES: [WATCHED], BOOKING_QUEUE: queue, ...erp.bindings, ...settings });

const events = () => owner`SELECT status_code, courier_status, source, processed_at IS NOT NULL AS processed, notified_at IS NOT NULL AS notified FROM tms.courier_status_events ORDER BY occurred_at`;
const openPushes = () => owner`SELECT order_ref FROM tms.courier_pushes WHERE processed_at IS NULL`;
const rung = (erp: Erp) => erp.alerts().map((alert) => (alert as { dedupeKey: string }).dedupeKey);

beforeEach(async () => {
  await resetTables();
  sent.length = 0;
  history.length = 0;
  vi.spyOn(SpxCourier.prototype, 'findOrders').mockImplementation((_by, ids) => {
    const booked = { pickupDate: null, weightG: null, lengthMm: null, widthMm: null, heightMm: null, declaredValueSen: null };
    return Promise.resolve(ids.map((id) => ({ id, result: { outcome: Outcome.OK, value: { orderRef: 'HC-DO-1', trackingNo: SPX_NO, booked, expected: null, history: [...history] } } })));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the SPX webhook answers at once (D24)', () => {
  it('saves and queues the message before anything is done with it', async () => {
    await addDraft(DO_1, BOOKED);
    const fields = statusOf('2001');
    expect((await push(fields)).status).toBe(200);
    expect(await owner`SELECT company_id, courier_code, order_ref, tracking_no, status_code, courier_status, processed_at, raw FROM tms.courier_pushes`).toEqual([
      { company_id: '1', courier_code: 'SPX', order_ref: 'HC-DO-1', tracking_no: SPX_NO, status_code: '2001', courier_status: 'IN_TRANSIT', processed_at: null, raw: fields },
    ]);
    expect(sent).toEqual([{ companyId: 1, companyCode: 'HOUZS', pushId: expect.any(String) as unknown }]);
    expect(await savedDo(DO_1)).toMatchObject({ courier_status: 'BOOKED' });
  });

  it('refuses a message without the right signature, and keeps nothing of it', async () => {
    const request = signedPush(statusOf('2001'));
    request.headers.set('check-sign', 'wrong');
    expect((await push({}, {}, request)).status).toBe(401);
    expect(await openPushes()).toEqual([]);
  });

  it.each([
    ['cannot be read', { tracking_no: SPX_NO }],
    ['is about a DO number of no company', { ...statusOf('2001'), order_id: 'XX-DO-1' }],
  ])('answers 200 to a signed message that %s, and only logs it', async (_label, fields) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await push(fields)).status).toBe(200);
    expect(await openPushes()).toEqual([]);
    expect(log).toHaveBeenCalledOnce();
  });

  it('says 503 while the SPX login is not set up', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await push(statusOf('2001'), { SPX_APP_SECRET: undefined })).status).toBe(503);
  });
});

describe('a new status reaches the DO and the ERP (D5)', () => {
  it('follows a parcel from the pickup to the customer', async () => {
    await addDraft(DO_1, BOOKED);
    const erp = erpWith({});
    expect(await receive(erp, statusOf('2001', 21, { edd_min: secondsAt(23, 1), edd_max: secondsAt(25, 1) }))).toMatchObject({ outcome: 'ok', explicitAcks: [sent[0]?.pushId] });
    expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_status: 'IN_TRANSIT', courier_eta_from: new Date('2026-12-23'), courier_eta_to: new Date('2026-12-25') });
    expect(erp.calls).toMatchObject([{ path: `/delivery-orders/${DO_1}/picked-up`, actingUser: 'system:webhook' }]);
    await receive(erp, statusOf('2006', 22));
    expect(await savedDo(DO_1)).toMatchObject({ courier_status: 'DELIVERING', courier_eta_to: new Date('2026-12-25') });
    await receive(erp, statusOf('4001', 23));
    expect(await savedDo(DO_1)).toMatchObject({ status: 'DELIVERED', courier_status: 'DELIVERED' });
    expect(await events()).toMatchObject([
      { status_code: '2001', source: 'WEBHOOK', processed: true },
      { status_code: '2006', source: 'WEBHOOK', processed: true },
      { status_code: '4001', source: 'WEBHOOK', processed: true },
    ]);
    expect(await openPushes()).toEqual([]);
    expect(erp.alerts()).toEqual([]);
  });

  it('does the pickup too when only the delivery arrives', async () => {
    await addDraft(DO_1, BOOKED);
    const erp = erpWith({});
    await receive(erp, statusOf('4001', 23));
    expect(erp.pathsCalled()).toEqual([`/delivery-orders/${DO_1}/picked-up`, `/delivery-orders/${DO_1}/delivered`]);
  });

  it('keeps an older status as a step, and never puts it or its expected days over a newer one', async () => {
    await addDraft(DO_1, { ...BOOKED, status: 'IN_TRANSIT', courier_status: 'DELIVERING', courier_status_code: '2006', courier_status_at: '2026-12-22T01:00:00Z', courier_eta_from: '2026-12-24', courier_eta_to: '2026-12-24' });
    await receive(erpWith({}), statusOf('2001', 21, { edd_min: secondsAt(27, 1), edd_max: secondsAt(27, 1) }));
    expect(await savedDo(DO_1)).toMatchObject({ courier_status: 'DELIVERING', courier_eta_to: new Date('2026-12-24') });
    expect(await events()).toMatchObject([{ status_code: '2001' }]);
  });

  it('cancels the DO in the ERP when SPX cancels the order', async () => {
    await addDraft(DO_1, BOOKED);
    const erp = erpWith({});
    await receive(erp, statusOf('7001'));
    expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_status: 'CANCELLED' });
    expect(erp.pathsCalled()).toContain(`/delivery-orders/${DO_1}/cancel`);
    expect(await events()).toMatchObject([{ status_code: '7001', processed: true }]);
  });

  it('is tried again while someone is working on the DO, and changes nothing meanwhile', async () => {
    await addDraft(DO_1, BOOKED);
    await owner`INSERT INTO tms.parcel_turns (company_id, delivery_order_id, holder, expires_at) VALUES (1, ${DO_1}, gen_random_uuid(), now() + interval '1 minute')`;
    const erp = erpWith({});
    expect(await receive(erp, statusOf('2001'))).toMatchObject({ explicitAcks: [], retryMessages: [{ msgId: sent[0]?.pushId }] });
    expect([await openPushes(), erp.calls, await savedDo(DO_1)]).toMatchObject([[{}], [], { courier_status: 'BOOKED' }]);
  });

  it('finds the order first when its create reply was lost', async () => {
    await addDraft(DO_1, { do_number: 'HC-DO-1', courier_code: 'SPX', courier_order_ref: 'HC-DO-1' });
    await receive(erpWith({}), statusOf('2001'));
    expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_tracking_no: SPX_NO, courier_status: 'IN_TRANSIT' });
    expect(await openPushes()).toEqual([]);
  });

  it('puts a message about another order of the DO aside', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await addDraft(DO_1, BOOKED);
    await receive(erpWith({}), { ...statusOf('4001'), tracking_no: 'SPXMY000000000002' });
    expect(await savedDo(DO_1)).toMatchObject({ courier_status: 'BOOKED' });
    expect(await openPushes()).toEqual([]);
    expect(log).toHaveBeenCalledWith({ event: 'push-of-no-parcel', orderRef: 'HC-DO-1', trackingNo: 'SPXMY000000000002' });
  });

  it('leaves the ERP step to the timer when the ERP does not answer', async () => {
    await addDraft(DO_1, BOOKED);
    const erp = erpWith({ shipped: noAnswer });
    await receive(erp, statusOf('2001'));
    expect(await events()).toMatchObject([{ processed: false }]);
    erp.rules.shipped = null;
    await runTimer(erp, PRODUCTION);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_last_error_kind: null });
    expect(await events()).toMatchObject([{ processed: true }]);
  });

  it('works on the message at once when the queue does not take it, and the timer does what the queue lost', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await addDraft(DO_1, BOOKED);
    const erp = erpWith({});
    await push(statusOf('2006', 22), { STATUS_QUEUE: { send: () => Promise.reject(new Error('over the daily limit')) }, ...erp.bindings });
    await vi.waitFor(async () => {
      expect(await openPushes()).toEqual([]);
    }, 10_000);
    await push(statusOf('4001', 23));
    await runTimer(erp, PRODUCTION);
    expect(await openPushes()).toHaveLength(1);
    await owner`UPDATE tms.courier_pushes SET received_at = now() - interval '16 minutes'`;
    await runTimer(erp, PRODUCTION);
    expect(await openPushes()).toEqual([]);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'DELIVERED' });
  });
});

describe('the bell for a problem (D5)', () => {
  it('keeps every problem as a step, and rings once for each DO and code', async () => {
    await addDraft(DO_1, BOOKED);
    const erp = erpWith({});
    for (const [code, day] of [['2006', 21], ['3001', 22], ['2006', 23], ['3001', 24]] as const) await receive(erp, statusOf(code, day));
    expect((await events()).map(({ status_code: code }) => code as string)).toEqual(['2006', '3001', '2006', '3001']);
    expect(erp.alerts()).toEqual([
      {
        kind: 'COURIER_PROBLEM',
        doId: DO_1,
        title: 'Parcel HC-DO-1: On Hold',
        body: expect.stringContaining('SPX says parcel HC-DO-1') as unknown,
        dedupeKey: `COURIER_PROBLEM:${DO_1}:3001`,
      },
    ]);
    await receive(erp, statusOf('5002', 25));
    expect(rung(erp)).toEqual([`COURIER_PROBLEM:${DO_1}:3001`, `COURIER_PROBLEM:${DO_1}:5002`]);
  });

  it('tells IT once about a code nobody knows, also from another DO, and the DO keeps its status', async () => {
    await addDraft(DO_1, BOOKED);
    await addDraft(DO_2, { ...BOOKED, do_number: 'HC-DO-2', courier_order_ref: 'HC-DO-2', courier_tracking_no: 'SPXMY000000000002' });
    const erp = erpWith({});
    await receive(erp, statusOf('8888'));
    await receive(erp, { ...statusOf('8888', 22), order_id: 'HC-DO-2', tracking_no: 'SPXMY000000000002' });
    expect(erp.alerts()).toMatchObject([{ kind: 'UNKNOWN_STATUS_CODE', doId: DO_1, dedupeKey: 'UNKNOWN_STATUS_CODE:1:SPX:8888' }]);
    expect(await Promise.all([DO_1, DO_2].map(savedDo))).toMatchObject([{ courier_status: 'BOOKED' }, { courier_status: 'BOOKED' }]);
    expect(await events()).toMatchObject([{ courier_status: null, notified: true }, { courier_status: null, notified: true }]);
  });

  it('rings again in the next run when the bell did not work', async () => {
    await addDraft(DO_1, BOOKED);
    const erp = erpWith({ alert: noAnswer });
    await receive(erp, statusOf('5001'));
    expect(await events()).toMatchObject([{ notified: false }]);
    erp.rules.alert = null;
    await runTimer(erp, PRODUCTION);
    expect(await events()).toMatchObject([{ notified: true }]);
  });

  it('rings nobody for a problem of a parcel that is delivered by now', async () => {
    await addDraft(DO_1, BOOKED);
    const erp = erpWith({ alert: noAnswer });
    await receive(erp, statusOf('3001', 21));
    await receive(erp, statusOf('4001', 22));
    const later = erpWith({});
    await runTimer(later, PRODUCTION);
    expect(later.alerts()).toEqual([]);
  });
});

describe('the status check makes up for lost messages (D19)', () => {
  const FAKE_BOOKED = { status: 'LOADED', courier_code: 'FAKE', courier_order_ref: 'DO-1', courier_tracking_no: TRACKING_NO, courier_status: 'BOOKED' };
  const checked = (minutesAgo: number, every = 60) => owner`INSERT INTO tms.settings (company_id, status_check_minutes, last_status_check_at) VALUES (1, ${every}, now() - make_interval(mins => ${minutesAgo}))
    ON CONFLICT (company_id) DO UPDATE SET status_check_minutes = ${every}, last_status_check_at = excluded.last_status_check_at`;

  it('asks the courier, saves every step and the expected days, and tells the ERP in the same run', async () => {
    await addDraft(DO_1, FAKE_BOOKED);
    await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKED_UP', 'ON_HOLD');
    await owner`UPDATE tms.fake_courier_orders SET pickup_date = '2026-12-21'`;
    const erp = erpWith({});
    await runTimer(erp);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_status: 'PROBLEM', courier_eta_from: new Date('2026-12-23'), courier_eta_to: new Date('2026-12-25') });
    expect(erp.pathsCalled()).toEqual([`/delivery-orders/${DO_1}/picked-up`, '/alerts']);
    expect(await events()).toMatchObject([{ source: 'HOURLY_CHECK' }, { source: 'HOURLY_CHECK' }, { source: 'HOURLY_CHECK', notified: true }]);
  });

  it.each([
    ['not before it is time', 30, 60, 0],
    ['when the time is over', 61, 60, 1],
    ['when the timer comes a little early', 59, 60, 1],
    ["at the company's own interval", 15, 15, 1],
  ])('checks %s', async (_label, minutesAgo, every, times) => {
    const ask = vi.spyOn(FakeCourier.prototype, 'findOrders');
    await addDraft(DO_1, FAKE_BOOKED);
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    await checked(minutesAgo, every);
    await runTimer(erpWith({}));
    await runTimer(erpWith({}));
    expect(ask).toHaveBeenCalledTimes(times);
  });

  it('asks nothing about a parcel that is delivered or cancelled', async () => {
    const ask = vi.spyOn(FakeCourier.prototype, 'findOrders');
    await addDraft(DO_1, { ...FAKE_BOOKED, status: 'DELIVERED', courier_status: 'DELIVERED' });
    await addDraft(DO_2, { ...FAKE_BOOKED, courier_order_ref: 'DO-2', courier_tracking_no: 'T2', status: 'CANCELLED', courier_status: 'CANCELLED' });
    await runTimer(erpWith({}));
    expect(ask).not.toHaveBeenCalled();
  });

  it('logs what the courier could not answer, and changes nothing', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(FakeCourier.prototype, 'findOrders').mockImplementation((_by, ids) =>
      Promise.resolve(ids.map((id) => ({ id, result: { outcome: Outcome.FAILED, failure: { kind: CourierErrorKind.SYSTEM, message: 'SPX is down.', rawCode: null, rawReply: null } } }))),
    );
    await addDraft(DO_1, FAKE_BOOKED);
    await runTimer(erpWith({}));
    expect(log).toHaveBeenCalledWith({ event: 'status-check-incomplete', company: 'HOUZS', courier: 'FAKE', reasons: ['SPX is down.'] });
    expect(await savedDo(DO_1)).toMatchObject({ courier_status: 'BOOKED', courier_last_error_kind: null });
  });

  it('leaves a DO that someone is working on for the next check', async () => {
    await addDraft(DO_1, FAKE_BOOKED);
    await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKED_UP');
    await owner`INSERT INTO tms.parcel_turns (company_id, delivery_order_id, holder, expires_at) VALUES (1, ${DO_1}, gen_random_uuid(), now() + interval '1 minute')`;
    await runTimer(erpWith({}));
    expect(await events()).toEqual([]);
  });
});
