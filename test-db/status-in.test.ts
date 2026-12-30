import { createExecutionContext, createMessageBatch, createScheduledController, getQueueResult } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CourierErrorKind, CourierStatus, Outcome, type FoundStatus } from '../src/courier/courier';
import { FakeCourier } from '../src/courier/fake/fake-courier';
import { SpxCourier } from '../src/courier/spx/spx-courier';
import { SPX_STATUSES } from '../src/courier/spx/statuses';
import worker, { app } from '../src/index';
import type { StatusMessage } from '../src/statuses/queue';
import { TEST_ACCOUNT, signedPush } from '../test/courier/spx-stand-in';
import { DETAILS, DO_1, DO_2, HYPERDRIVE, STAGING, TRACKING_NO, WATCHED, addCourierOrder, addDraft, erpWith, noAnswer, owner, problem, queue, resetTables, savedDo, type Erp } from './booking-helpers';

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
const PICKUP = { start: '2026-12-21T01:00:00.000Z', end: '2026-12-21T04:00:00.000Z' };
const WITH_PICKUP = { ...BOOKED, courier_pickup_slot_start: PICKUP.start, courier_pickup_slot_end: PICKUP.end };
const secondsAt = (day: number, hour: number) => Date.UTC(2026, 11, day, hour) / 1_000;
const statusOf = (statusCode: string, day = 21, more: object = {}) => ({ order_id: 'HC-DO-1', tracking_no: SPX_NO, status_code: statusCode, timestamp: secondsAt(day, 1), id: '1', ...more });

const sent: StatusMessage[] = [];
const statusQueue = {
  send: (message: StatusMessage) => {
    sent.push(message);
    return Promise.resolve();
  },
};

const history: FoundStatus[] = [];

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
  history.push({ status: SPX_STATUSES.get(statusCode)?.status ?? null, statusCode, occurredAt: new Date(timestamp * 1_000), isTimeExact: true, raw: {} });
  expect((await push(fields)).status).toBe(200);
  const message = sent.at(-1);
  if (message === undefined) throw new Error('nothing was queued');
  return deliver(message, erp);
}

const runTimer = (erp: Erp, settings: object = {}) =>
  worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: new Date() }), { ...env, HYPERDRIVE, ...STAGING, COMPANIES: [WATCHED], BOOKING_QUEUE: queue, ...erp.bindings, ...settings });

const events = () => owner`SELECT status_code, courier_status, source, processed_at IS NOT NULL AS processed, notified_at IS NOT NULL AS notified FROM tms.courier_status_events ORDER BY occurred_at`;
const addUnknownStep = (statusCode: string, day: number) => owner`INSERT INTO tms.courier_status_events (company_id, delivery_order_id, courier_code, tracking_no, status_code, courier_status, occurred_at, received_at, source, raw, processed_at, notified_at)
  VALUES (1, ${DO_1}, 'SPX', ${SPX_NO}, ${statusCode}, NULL, ${new Date(secondsAt(day, 1) * 1_000)}, now(), 'WEBHOOK', '{}', now(), now())`;
const openPushes = () => owner`SELECT order_ref FROM tms.courier_pushes WHERE processed_at IS NULL`;
const NO_DETAILS = { pickupDate: null, weightG: null, lengthMm: null, widthMm: null, heightMm: null, declaredValueSen: null };
const SPX_IS_DOWN = { outcome: Outcome.FAILED, failure: { kind: CourierErrorKind.SYSTEM, message: 'SPX is down.', rawCode: null, rawReply: null } } as const;
const spxAnswers = (result: Awaited<ReturnType<SpxCourier['findOrders']>>[number]['result']) =>
  vi.spyOn(SpxCourier.prototype, 'findOrders').mockImplementation((_by, ids) => Promise.resolve(ids.map((id) => ({ id, result }))));
const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);
const rung = (erp: Erp) => erp.alerts().map((alert) => (alert as { dedupeKey: string }).dedupeKey);

beforeEach(async () => {
  await resetTables();
  sent.length = 0;
  history.length = 0;
  vi.spyOn(SpxCourier.prototype, 'actualFees').mockImplementation((ids) => Promise.resolve(ids.map((id) => ({ id, result: { outcome: Outcome.OK, value: null } }))));
  vi.spyOn(SpxCourier.prototype, 'findOrders').mockImplementation((_by, ids) => {
    return Promise.resolve(ids.map((id) => ({ id, result: { outcome: Outcome.OK, value: { orderRef: 'HC-DO-1', trackingNo: SPX_NO, booked: NO_DETAILS, expected: null, trackingUrl: null, history: [...history] } } })));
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

  it("keeps the address of the courier's own page, and a later message without one does not remove it", async () => {
    await addDraft(DO_1, BOOKED);
    await receive(erpWith({}), statusOf('2001', 21, { tracking_link: 'https://spx.test/track?no=1' }));
    expect(await savedDo(DO_1)).toMatchObject({ courier_tracking_url: 'https://spx.test/track?no=1' });
    await receive(erpWith({}), statusOf('2006', 22));
    expect(await savedDo(DO_1)).toMatchObject({ courier_status: 'DELIVERING', courier_tracking_url: 'https://spx.test/track?no=1' });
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

  it('tells the ERP at once, also when SPX does not answer a question', async () => {
    const ask = spxAnswers(SPX_IS_DOWN);
    await addDraft(DO_1, WITH_PICKUP);
    const erp = erpWith({ shipped: noAnswer });
    await receive(erp, statusOf('2001'));
    expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_kind: 'SYSTEM' });
    erp.rules.shipped = null;
    await receive(erp, statusOf('4001', 23));
    expect(await savedDo(DO_1)).toMatchObject({ status: 'DELIVERED', courier_last_error_kind: null });
    expect(erp.alerts()).toEqual([]);
    expect(ask).not.toHaveBeenCalled();
  });

  it('finishes a step the ERP has not heard without asking SPX, when nothing else is wrong', async () => {
    spxAnswers(SPX_IS_DOWN);
    await addDraft(DO_1, { ...BOOKED, courier_status: 'IN_TRANSIT', courier_status_code: '2001' });
    await owner`INSERT INTO tms.courier_status_events (company_id, delivery_order_id, courier_code, tracking_no, status_code, courier_status, occurred_at, received_at, source, raw)
      VALUES (1, ${DO_1}, 'SPX', ${SPX_NO}, '2001', 'IN_TRANSIT', '2026-12-21T01:00:00Z', '2026-12-21T01:00:00Z', 'WEBHOOK', '{}')`;
    await owner`INSERT INTO tms.settings (company_id, last_status_check_at) VALUES (1, now())`;
    const erp = erpWith({});
    await runTimer(erp, PRODUCTION);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_last_error_kind: null });
    expect(erp.alerts()).toEqual([]);
  });

  it('tells the ERP once that the parcel is on its way, and nothing about the steps after that', async () => {
    await addDraft(DO_1, BOOKED);
    const erp = erpWith({});
    await receive(erp, statusOf('2001', 21));
    erp.rules.shipped = noAnswer;
    for (const [code, day] of [['2001', 22], ['2006', 23], ['3001', 24]] as const) await receive(erp, statusOf(code, day));
    expect(erp.pathsCalled()).toEqual([`/delivery-orders/${DO_1}/picked-up`, '/alerts']);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_status: 'PROBLEM', courier_last_error_kind: null });
    expect((await events()).map(({ processed }) => processed as boolean)).toEqual([true, true, true, true]);
  });

  it('says why the order was cancelled beside why the ERP does not cancel the DO, and rings again when it does', async () => {
    await addDraft(DO_1, BOOKED);
    const erp = erpWith({ cancel: () => problem(409, 'has_downstream', 'Cancel the invoice first.') });
    await receive(erp, statusOf('7001'));
    const refused = 'The courier order was cancelled. Make a new parcel. The courier order is cancelled, but the ERP did not accept that. Cancel the invoice first.';
    expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_msg: refused });
    expect(erp.alerts()).toMatchObject([{ title: 'Parcel HC-DO-1: not cancelled in the ERP', body: refused }]);
    erp.rules.cancel = null;
    await runTimer(erp, PRODUCTION);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_last_error_kind: null });
    expect(erp.alerts().at(-1)).toMatchObject({ title: 'Parcel HC-DO-1: cancelled', body: 'The courier order was cancelled. Make a new parcel. The TMS cancelled this parcel by itself.' });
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

  describe('when SPX does not show the order of a lost create reply', () => {
    const UNANSWERED = { do_number: 'HC-DO-1', courier_code: 'SPX', courier_last_error_kind: 'DATA', courier_last_error_msg: 'x' };
    const addSpxAttempt = () => owner`
      INSERT INTO tms.courier_create_attempts (company_id, delivery_order_id, courier_code, order_ref, attempted_by, outcome, error_message, request, created_at, answered_at)
      VALUES (1, ${DO_1}, 'SPX', 'HC-DO-1', 42, 'NOT_SURE', 'x', ${owner.json({ ...DETAILS, pickupSlot: PICKUP })}, now() - interval '3 minutes', now() - interval '2 minutes')`;

    it.each([
      ['while the DO waits for the answer', 'HC-DO-1'],
      ['after the DO is a plain draft again', null],
    ])('takes the order from the message %s', async (_label, orderRef) => {
      spxAnswers({ outcome: Outcome.OK, value: null });
      await addDraft(DO_1, { ...UNANSWERED, courier_order_ref: orderRef });
      await addSpxAttempt();
      const erp = erpWith({});
      await receive(erp, statusOf('1001'));
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_order_ref: 'HC-DO-1', courier_tracking_no: SPX_NO, courier_status: 'BOOKED', courier_status_code: '1001', courier_last_error_kind: null });
      expect(await savedDo(DO_1)).toMatchObject({ courier_weight_g: DETAILS.weightG, courier_pickup_slot_start: new Date(PICKUP.start) });
      expect(erp.pathsCalled()).toEqual(['/delivery-orders/postage-confirmed']);
      expect(await owner`SELECT outcome FROM tms.courier_create_attempts`).toEqual([{ outcome: 'OK' }]);
      expect(await events()).toMatchObject([{ status_code: '1001', source: 'WEBHOOK' }]);
      expect(await openPushes()).toEqual([]);
    });

    it('cancels the order at SPX when staff cancelled the DO meanwhile', async () => {
      spxAnswers({ outcome: Outcome.OK, value: null });
      const cancel = vi.spyOn(SpxCourier.prototype, 'cancelOrders').mockImplementation((numbers) => Promise.resolve(numbers.map((id) => ({ id, result: { outcome: Outcome.OK, value: null } }))));
      await addDraft(DO_1, { ...UNANSWERED, status: 'CANCELLED' });
      await addSpxAttempt();
      await receive(erpWith({}), statusOf('1001'));
      expect(cancel).toHaveBeenCalledWith([SPX_NO]);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_tracking_no: SPX_NO, courier_status: 'CANCELLED', courier_last_error_kind: null });
    });

    it('waits while someone is working on the DO', async () => {
      await addDraft(DO_1, UNANSWERED);
      await addSpxAttempt();
      await owner`INSERT INTO tms.parcel_turns (company_id, delivery_order_id, holder, expires_at) VALUES (1, ${DO_1}, gen_random_uuid(), now() + interval '1 minute')`;
      expect(await receive(erpWith({}), statusOf('1001'))).toMatchObject({ explicitAcks: [] });
      expect(await savedDo(DO_1)).toMatchObject({ courier_order_ref: null, courier_tracking_no: null });
      expect(await openPushes()).toHaveLength(1);
    });

    it('takes no order for a DO that was never booked', async () => {
      quiet();
      await addDraft(DO_1, UNANSWERED);
      await receive(erpWith({}), statusOf('1001'));
      expect(await savedDo(DO_1)).toMatchObject({ courier_order_ref: null, courier_tracking_no: null });
      expect(await openPushes()).toEqual([]);
    });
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

  it('rings staff about a problem that IT heard of while nobody knew the code', async () => {
    await addDraft(DO_1, BOOKED);
    await addUnknownStep('3001', 20);
    const erp = erpWith({});
    await receive(erp, statusOf('3001', 22));
    expect(rung(erp)).toEqual([`COURIER_PROBLEM:${DO_1}:3001`]);
  });

  it('rings about the other parcels when the ERP always refuses the bell of the oldest one', async () => {
    await addDraft(DO_1, BOOKED);
    await addDraft(DO_2, { ...BOOKED, do_number: 'HC-DO-2', courier_order_ref: 'HC-DO-2', courier_tracking_no: 'SPXMY000000000002' });
    const erp = erpWith({ alert: noAnswer });
    await receive(erp, statusOf('3001', 21));
    await receive(erp, { ...statusOf('3001', 22), order_id: 'HC-DO-2', tracking_no: 'SPXMY000000000002' });
    await owner`INSERT INTO tms.settings (company_id, last_status_check_at) VALUES (1, now())`;
    erp.rules.alert = (alert) => (alert?.['doId'] === DO_1 ? problem(404, 'not_found_in_company', 'x') : null);
    let next = 1;
    vi.spyOn(Math, 'random').mockImplementation(() => (next /= 2));
    await runTimer(erp, PRODUCTION);
    expect(await owner`SELECT delivery_order_id FROM tms.courier_status_events WHERE notified_at IS NOT NULL`).toEqual([{ delivery_order_id: DO_2 }]);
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

  it("fills in the address of the courier's own page of a parcel that was booked without one", async () => {
    await addDraft(DO_1, BOOKED);
    const step = { status: CourierStatus.BOOKED, statusCode: '1001', occurredAt: new Date(secondsAt(20, 1) * 1_000), isTimeExact: true, raw: {} };
    spxAnswers({ outcome: Outcome.OK, value: { orderRef: 'HC-DO-1', trackingNo: SPX_NO, booked: NO_DETAILS, expected: null, trackingUrl: 'https://spx.test/track', history: [step] } });
    await runTimer(erpWith({}), PRODUCTION);
    expect(await savedDo(DO_1)).toMatchObject({ courier_tracking_url: 'https://spx.test/track' });
  });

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

  it.each([
    [CourierStatus.CANCELLED, 'CANCELLED', 'CANCELLED', ['cancel']],
    [CourierStatus.IN_TRANSIT, 'PICKED_UP', 'IN_TRANSIT', ['picked-up']],
    [CourierStatus.DELIVERED, 'DELIVERED', 'DELIVERED', ['picked-up', 'delivered']],
  ])('tells the ERP that a parcel is %s, also when the courier does not say since when', async (status, statusCode, doStatus, steps) => {
    const value = { orderRef: 'DO-1', trackingNo: TRACKING_NO, booked: NO_DETAILS, expected: null, trackingUrl: null, history: [{ status, statusCode, occurredAt: null, isTimeExact: false, raw: {} }] };
    vi.spyOn(FakeCourier.prototype, 'findOrders').mockImplementation((_by, ids) => Promise.resolve(ids.map((id) => ({ id, result: { outcome: Outcome.OK, value } }))));
    await addDraft(DO_1, FAKE_BOOKED);
    const erp = erpWith({});
    await runTimer(erp);
    expect(await savedDo(DO_1)).toMatchObject({ status: doStatus, courier_status: status, courier_last_error_kind: null });
    expect(erp.pathsCalled().filter((path) => path !== '/alerts')).toEqual(steps.map((step) => `/delivery-orders/${DO_1}/${step}`));
    await checked(61);
    await runTimer(erp);
    expect(erp.pathsCalled().filter((path) => path !== '/alerts')).toHaveLength(steps.length);
  });

  it('does not keep a status again whose time SPX did not say, when the message about it came before', async () => {
    await addDraft(DO_1, BOOKED);
    const erp = erpWith({});
    await receive(erp, statusOf('2006', 21));
    await receive(erp, statusOf('3001', 22));
    history.splice(1, 1, { status: CourierStatus.PROBLEM, statusCode: '3001', occurredAt: new Date(secondsAt(21, 1) * 1_000), isTimeExact: false, raw: {} });
    await runTimer(erp, PRODUCTION);
    expect((await events()).map(({ status_code: code }) => code as string)).toEqual(['2006', '3001']);
    history.splice(1, 1, { status: CourierStatus.PROBLEM, statusCode: '5002', occurredAt: new Date(secondsAt(21, 1) * 1_000), isTimeExact: false, raw: {} });
    await checked(61);
    await runTimer(erp, PRODUCTION);
    expect((await events()).map(({ status_code: code }) => code as string).toSorted()).toEqual(['2006', '3001', '5002']);
  });

  describe('when IT has added a code that nobody knew when it came (D5)', () => {
    const ON_ITS_WAY = { ...BOOKED, status: 'IN_TRANSIT', courier_status: 'IN_TRANSIT', courier_status_code: '2001', courier_status_at: '2026-12-21T01:00:00Z' };
    const stepAt = (statusCode: string, day: number, isTimeExact = true): FoundStatus => ({ status: SPX_STATUSES.get(statusCode)?.status ?? null, statusCode, occurredAt: new Date(secondsAt(day, 1) * 1_000), isTimeExact, raw: {} });

    it.each([
      ['says when', stepAt('4001', 23)],
      ['does not say when', stepAt('4001', 21, false)],
    ])('tells the ERP of the delivery, with the time that is saved, also when SPX %s', async (_label, delivered) => {
      await addDraft(DO_1, ON_ITS_WAY);
      await addUnknownStep('4001', 23);
      history.push(stepAt('2001', 21), delivered);
      const erp = erpWith({});
      await runTimer(erp, PRODUCTION);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'DELIVERED', courier_status: 'DELIVERED' });
      expect(erp.calls.at(-1)).toMatchObject({ path: `/delivery-orders/${DO_1}/delivered`, body: { deliveredAt: '2026-12-23T01:00:00.000Z' } });
      expect(await events()).toMatchObject([{ status_code: '2001' }, { status_code: '4001', courier_status: 'DELIVERED', processed: true }]);
    });

    it('rings staff once about the problem it means', async () => {
      await addDraft(DO_1, ON_ITS_WAY);
      await addUnknownStep('3001', 22);
      history.push(stepAt('2001', 21), stepAt('3001', 22));
      const erp = erpWith({});
      await runTimer(erp, PRODUCTION);
      await checked(61);
      await runTimer(erp, PRODUCTION);
      expect(rung(erp)).toEqual([`COURIER_PROBLEM:${DO_1}:3001`]);
      expect(await events()).toMatchObject([{ status_code: '2001' }, { status_code: '3001', courier_status: 'PROBLEM', notified: true }]);
    });

    it('leaves the step as it was while the code still means nothing', async () => {
      await addDraft(DO_1, ON_ITS_WAY);
      await addUnknownStep('8888', 22);
      history.push(stepAt('2001', 21), stepAt('8888', 22));
      const erp = erpWith({});
      await runTimer(erp, PRODUCTION);
      expect(erp.alerts()).toEqual([]);
      expect(await events()).toMatchObject([{ status_code: '2001' }, { status_code: '8888', courier_status: null, processed: true, notified: true }]);
    });
  });

  it('saves the other parcels when one of them cannot be saved', async () => {
    const log = quiet();
    const second = 'TEST000000000002';
    vi.spyOn(FakeCourier.prototype, 'findOrders').mockImplementation((_by, ids) =>
      Promise.resolve(
        ids.map((id) => {
          const step = { status: CourierStatus.IN_TRANSIT, statusCode: 'PICKED_UP', occurredAt: new Date('2026-12-21T01:00:00Z'), isTimeExact: true, raw: { note: id === second ? 'x' : '\u0000' } };
          return { id, result: { outcome: Outcome.OK, value: { orderRef: 'DO-1', trackingNo: id, booked: NO_DETAILS, expected: null, trackingUrl: null, history: [step] } } };
        }),
      ),
    );
    await addDraft(DO_1, FAKE_BOOKED);
    await addDraft(DO_2, { ...FAKE_BOOKED, courier_order_ref: 'DO-2', courier_tracking_no: second });
    await runTimer(erpWith({}));
    expect(await Promise.all([DO_1, DO_2].map(savedDo))).toMatchObject([{ status: 'LOADED' }, { status: 'IN_TRANSIT' }]);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: 'status-not-saved', doId: DO_1 }));
  });

  it('leaves a DO that someone is working on for the next check', async () => {
    await addDraft(DO_1, FAKE_BOOKED);
    await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKED_UP');
    await owner`INSERT INTO tms.parcel_turns (company_id, delivery_order_id, holder, expires_at) VALUES (1, ${DO_1}, gen_random_uuid(), now() + interval '1 minute')`;
    await runTimer(erpWith({}));
    expect(await events()).toEqual([]);
  });
});
