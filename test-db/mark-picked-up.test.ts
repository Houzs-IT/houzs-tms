import { createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CourierErrorKind, Outcome } from '../src/courier/courier';
import { FakeCourier } from '../src/courier/fake/fake-courier';
import worker from '../src/index';
import { COMPANY_2990 } from '../test/auth/passes';
import { DO_1, DO_2, HYPERDRIVE, STAGING, TRACKING_NO, WATCHED, addDraft, call, erpWith, noAnswer, owner, problem, queue, resetTables, savedDo, type Erp } from './booking-helpers';

const REASON = 'The SPX driver signed for it.';
const PICKED_UP_PATH = `/delivery-orders/${DO_1}/picked-up`;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const PACKED = {
  status: 'LOADED',
  courier_code: 'FAKE',
  courier_order_ref: 'DO-1',
  courier_tracking_no: TRACKING_NO,
  courier_status: 'PACKED',
  courier_status_code: 'PENDING_PICKUP',
  courier_status_at: hoursAgo(60),
  courier_packed_at: hoursAgo(50),
};
const NOT_ONE_DAY = 'This is only possible when SPX has given the TMS no answer for 1 day. Nothing changed.';

const press = (erp: Erp, options: { reason?: string; doId?: string; companyId?: number; capabilities?: string[] } = {}) =>
  call('POST', '/parcels/mark-picked-up', {
    erp,
    body: { doId: options.doId ?? DO_1, reason: options.reason ?? REASON },
    capabilities: options.capabilities ?? ['scm.access', 'scm.do.courier_manage'],
    ...(options.companyId === undefined ? {} : { companyId: options.companyId }),
  });

const runTimer = (erp: Erp) =>
  worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: new Date() }), { ...env, HYPERDRIVE, ...STAGING, COMPANIES: [WATCHED], BOOKING_QUEUE: queue, ...erp.bindings });

const checkNow = async (erp: Erp) => {
  await owner`UPDATE tms.settings SET last_status_check_at = NULL`;
  await runTimer(erp);
};

const silentSince = (hours: number, companyId = 1) => owner`INSERT INTO tms.courier_outages (company_id, courier_code, no_answer_since) VALUES (${companyId}, 'FAKE', now() - make_interval(mins => ${Math.round(hours * 60)}))`;
const outages = () => owner`SELECT company_id, courier_code, no_answer_since FROM tms.courier_outages`;
const marks = () => owner`SELECT company_id, delivery_order_id, marked_by, reason FROM tms.manual_pickups`;
const events = () => owner`SELECT status_code, courier_status, source, processed_at IS NOT NULL AS processed FROM tms.courier_status_events ORDER BY occurred_at`;
const turns = () => owner`SELECT delivery_order_id FROM tms.parcel_turns`;

const failWith = (kind: CourierErrorKind) => ({ outcome: Outcome.FAILED, failure: { kind, message: 'SPX is down.', rawCode: null, rawReply: null } }) as const;
const courierIsDown = () => vi.spyOn(FakeCourier.prototype, 'findOrders').mockImplementation((_by, ids) => Promise.resolve(ids.map((id) => ({ id, result: failWith(CourierErrorKind.SYSTEM) }))));

const step = (statusCode: string, hours: number) => ({ statusCode, occurredAt: hoursAgo(hours) });
const courierSays = async (...history: { statusCode: string; occurredAt: string }[]) => {
  vi.restoreAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await owner`DELETE FROM tms.fake_courier_orders`;
  await owner`INSERT INTO tms.fake_courier_orders (company_id, order_ref, tracking_no, recipient_postcode, weight_g, billed_weight_g, history) VALUES (1, 'DO-1', ${TRACKING_NO}, '50000', 1500, 1500, ${owner.json(history)})`;
};

async function buttonOf(doId: string): Promise<unknown> {
  const { json } = await call('GET', '/parcels', { erp: erpWith({}) });
  return (json['salesOrders'] as { parcels: { doId: string; canMarkPickedUp: boolean }[] }[]).flatMap(({ parcels }) => parcels).find((parcel) => parcel.doId === doId)?.canMarkPickedUp;
}

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await resetTables();
  await owner`INSERT INTO tms.settings (company_id, last_status_check_at) VALUES (1, now())`;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('since when a courier gives no answer (owner, 2026-12-30)', () => {
  it('keeps the first time, and forgets it as soon as the courier answers', async () => {
    await addDraft(DO_1, PACKED);
    courierIsDown();
    await checkNow(erpWith({}));
    const first = await outages();
    expect(first).toMatchObject([{ company_id: '1', courier_code: 'FAKE' }]);
    await checkNow(erpWith({}));
    expect(await outages()).toEqual(first);
    await courierSays(step('PENDING_PICKUP', 60));
    await checkNow(erpWith({}));
    expect(await outages()).toEqual([]);
  });

  it.each([
    ['has no such parcel', { outcome: Outcome.OK, value: null } as const],
    ['refuses the question about it', failWith(CourierErrorKind.DATA)],
  ])('counts it as an answer when the courier %s', async (_label, result) => {
    await addDraft(DO_1, PACKED);
    await silentSince(30);
    vi.spyOn(FakeCourier.prototype, 'findOrders').mockImplementation((_by, ids) => Promise.resolve(ids.map((id) => ({ id, result }))));
    await checkNow(erpWith({}));
    expect(await outages()).toEqual([]);
  });

  it('counts one answer among many parcels as an answer', async () => {
    await addDraft(DO_1, PACKED);
    await addDraft(DO_2, { ...PACKED, courier_order_ref: 'DO-2', courier_tracking_no: 'TEST2' });
    await silentSince(30);
    vi.spyOn(FakeCourier.prototype, 'findOrders').mockImplementation((_by, ids) =>
      Promise.resolve(ids.map((id) => ({ id, result: id === 'TEST2' ? ({ outcome: Outcome.OK, value: null } as const) : failWith(CourierErrorKind.SYSTEM) }))),
    );
    await checkNow(erpWith({}));
    expect(await outages()).toEqual([]);
  });

  it('forgets it when there is no parcel left to ask about, so two failures far apart are not one long silence', async () => {
    await silentSince(100);
    await checkNow(erpWith({}));
    expect(await outages()).toEqual([]);
  });
});

describe('the button in the parcel list', () => {
  const LOOKS = [
    ['packed, and the courier is silent for a day', PACKED, 24.1, true],
    ['packed, but the courier is silent for less than a day', PACKED, 23.8, false],
    ['not packed', { ...PACKED, courier_status: 'BOOKED', courier_packed_at: null }, 30, false],
    ['collected', { ...PACKED, status: 'IN_TRANSIT', courier_status: 'IN_TRANSIT', courier_status_code: 'PICKED_UP' }, 30, false],
    ['of which the pickup failed', { ...PACKED, courier_status: 'PROBLEM', courier_status_code: 'PICKUP_FAILED' }, 30, false],
    ['that staff asked to cancel', { ...PACKED, courier_cancel_reason: 'x' }, 30, false],
    ['of a cancelled DO', { ...PACKED, status: 'CANCELLED' }, 30, false],
  ] as const;

  it.each(LOOKS)('treats a parcel %s the same in the list and when it is pressed', async (_label, columns, hours, isAllowed) => {
    await addDraft(DO_1, columns);
    await silentSince(hours);
    courierIsDown();
    expect(await buttonOf(DO_1)).toBe(isAllowed);
    const before = await savedDo(DO_1);
    const erp = erpWith({});
    const { status, json } = await press(erp);
    expect(status).toBe(isAllowed ? 200 : 409);
    if (isAllowed) return;
    expect(json).toMatchObject({ error: 'cannot_mark_picked_up' });
    expect([await savedDo(DO_1), await marks(), await turns(), erp.calls]).toEqual([before, [], [], []]);
  });

  it('is not there while the courier answers, or when it is silent for another company only', async () => {
    await addDraft(DO_1, PACKED);
    expect(await buttonOf(DO_1)).toBe(false);
    await silentSince(30, 2);
    expect(await buttonOf(DO_1)).toBe(false);
    expect(await press(erpWith({}))).toEqual({ status: 409, json: { error: 'cannot_mark_picked_up', message: NOT_ONE_DAY } });
  });

  it('is not there for a parcel that shows Packed again after it was collected (D5)', async () => {
    await addDraft(DO_1, PACKED);
    await silentSince(30);
    await owner`INSERT INTO tms.courier_status_events (company_id, delivery_order_id, courier_code, tracking_no, status_code, courier_status, occurred_at, received_at, source, raw, processed_at)
      VALUES (1, ${DO_1}, 'FAKE', ${TRACKING_NO}, 'PICKED_UP', 'IN_TRANSIT', ${hoursAgo(70)}, now(), 'WEBHOOK', '{}', now())`;
    expect(await buttonOf(DO_1)).toBe(false);
    expect((await press(erpWith({}))).status).toBe(409);
  });
});

describe('POST /api/tms/parcels/mark-picked-up', () => {
  beforeEach(async () => {
    await addDraft(DO_1, PACKED);
    await silentSince(30);
  });

  it('asks the courier once more, then marks the parcel, tells the ERP and records who and why', async () => {
    const ask = courierIsDown();
    const erp = erpWith({});
    const from = Date.now();
    expect(await press(erp, { reason: `  ${REASON} ` })).toEqual({ status: 200, json: { doId: DO_1, doNumber: 'DO-1', result: 'MARKED', message: null } });
    expect(ask).toHaveBeenCalledTimes(1);
    const saved = await savedDo(DO_1);
    expect(saved).toMatchObject({ status: 'IN_TRANSIT', courier_status: 'IN_TRANSIT', courier_last_error_kind: null });
    const at = (saved['courier_status_at'] as Date).getTime();
    expect(at).toBeGreaterThanOrEqual(from);
    expect(erp.calls).toMatchObject([{ path: PICKED_UP_PATH, body: { pickedUpAt: new Date(at).toISOString() }, actingUser: '42' }]);
    expect(await marks()).toEqual([{ company_id: '1', delivery_order_id: DO_1, marked_by: '42', reason: REASON }]);
    expect(await events()).toEqual([{ status_code: 'MARKED_BY_STAFF', courier_status: 'IN_TRANSIT', source: 'MANUAL', processed: true }]);
    expect(await turns()).toEqual([]);
    const { json } = await call('GET', '/parcels', { erp: erpWith({}) });
    expect(json['salesOrders']).toMatchObject([{ parcels: [{ status: 'IN_TRANSIT', statusLabel: 'In Transit', canMarkPickedUp: false, needsAttention: false }] }]);
  });

  it('changes nothing more when it is pressed twice', async () => {
    courierIsDown();
    const erp = erpWith({});
    await press(erp);
    expect((await press(erp)).status).toBe(409);
    expect(await marks()).toHaveLength(1);
    expect(erp.pathsCalled()).toEqual([PICKED_UP_PATH]);
  });

  it.each([
    ['still waits for pickup', [step('PENDING_PICKUP', 60)], 'PACKED', 'LOADED', [], 'SPX answers again, so its status is used: Packed.'],
    ['is collected', [step('PENDING_PICKUP', 60), step('PICKED_UP', 5)], 'IN_TRANSIT', 'IN_TRANSIT', [PICKED_UP_PATH], 'SPX answers again, so its status is used: In Transit.'],
  ])("uses the courier's answer when it says that the parcel %s", async (_label, history, status, doStatus, paths, message) => {
    await courierSays(...history);
    const erp = erpWith({});
    expect((await press(erp)).json).toEqual({ doId: DO_1, doNumber: 'DO-1', result: 'COURIER_ANSWERED', message });
    expect(await savedDo(DO_1)).toMatchObject({ courier_status: status, status: doStatus });
    expect(erp.pathsCalled()).toEqual(paths);
    expect([await marks(), await outages(), await turns()]).toEqual([[], [], []]);
  });

  it('rings the bell for a problem that the courier answers with', async () => {
    await courierSays(step('PENDING_PICKUP', 60), step('PICKUP_FAILED', 5));
    const erp = erpWith({});
    await press(erp);
    expect(erp.alerts()).toMatchObject([{ kind: 'COURIER_PROBLEM', doId: DO_1 }]);
  });

  it('does not mark a parcel that the courier says it does not have', async () => {
    vi.spyOn(FakeCourier.prototype, 'findOrders').mockImplementation((_by, ids) => Promise.resolve(ids.map((id) => ({ id, result: { outcome: Outcome.OK, value: null } }))));
    expect((await press(erpWith({}))).json).toMatchObject({ result: 'COURIER_ANSWERED', message: 'SPX has no order with this tracking number. Please contact IT.' });
    expect(await savedDo(DO_1)).toMatchObject({ courier_status: 'PACKED' });
    expect([await marks(), await outages()]).toEqual([[], []]);
  });

  it('is told to the ERP by the timer when the ERP does not answer, also while the courier stays silent', async () => {
    courierIsDown();
    const erp = erpWith({ shipped: noAnswer });
    expect((await press(erp)).json).toMatchObject({ result: 'MARKED', message: 'SPX has this order, but the ERP is not updated yet. The TMS will try again by itself.' });
    expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_status: 'IN_TRANSIT' });
    erp.rules.shipped = null;
    await runTimer(erp);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_status: 'IN_TRANSIT', courier_last_error_kind: null });
    expect(await events()).toMatchObject([{ processed: true }]);
  });

  it('says so when someone else is working on the parcel', async () => {
    await owner`INSERT INTO tms.parcel_turns (company_id, delivery_order_id, holder, expires_at) VALUES (1, ${DO_1}, ${DO_2}, now() + interval '1 minute')`;
    expect(await press(erpWith({}))).toMatchObject({ status: 409, json: { error: 'parcel_busy' } });
    expect(await marks()).toEqual([]);
  });

  it.each([
    ['without a reason', { reason: '  ' }, 400, 'invalid_body'],
    ['with a reason that is too long', { reason: 'x'.repeat(501) }, 400, 'invalid_body'],
    ['about a wrong id', { doId: 'x' }, 400, 'invalid_body'],
    ['about a DO that is not there', { doId: DO_2 }, 404, 'parcel_not_found'],
    ['about a DO of another company', { companyId: COMPANY_2990.id }, 404, 'parcel_not_found'],
    ['by someone who may only look', { capabilities: ['scm.access', 'scm.do.courier_view'] }, 403, 'forbidden'],
  ])('refuses a request %s', async (_label, options, status, error) => {
    expect(await press(erpWith({}), options)).toMatchObject({ status, json: { error } });
    expect(await marks()).toEqual([]);
  });

  it('follows the ERP when it does not accept the pickup', async () => {
    courierIsDown();
    const erp = erpWith({ shipped: () => problem(409, 'wrong_status', 'The DO is on hold.') });
    expect((await press(erp)).json).toMatchObject({ result: 'MARKED', message: 'SPX has collected this parcel, but the ERP did not accept that. The DO is on hold.' });
  });
});

describe('after the courier is back, its status counts again', () => {
  beforeEach(async () => {
    await addDraft(DO_1, PACKED);
    await silentSince(30);
    courierIsDown();
    await press(erpWith({}));
  });

  it.each([
    ['collected before staff marked it', [step('PICKED_UP', 8)], 'IN_TRANSIT', 'PICKED_UP', 'IN_TRANSIT', 0],
    ['delivered before staff marked it', [step('PICKED_UP', 8), step('DELIVERED', 2)], 'DELIVERED', 'DELIVERED', 'DELIVERED', 1],
    ['on hold since before staff marked it', [step('PICKED_UP', 8), step('ON_HOLD', 2)], 'PROBLEM', 'ON_HOLD', 'IN_TRANSIT', 0],
    ['still waiting for pickup', [], 'IN_TRANSIT', 'MARKED_BY_STAFF', 'IN_TRANSIT', 0],
    ['one that it failed to collect before staff marked it', [step('PICKUP_FAILED', 5)], 'IN_TRANSIT', 'MARKED_BY_STAFF', 'IN_TRANSIT', 0],
  ])('when the parcel is %s', async (_label, later, status, code, doStatus, deliveredCalls) => {
    await courierSays(step('PENDING_PICKUP', 60), ...later);
    const erp = erpWith({});
    await checkNow(erp);
    expect(await savedDo(DO_1)).toMatchObject({ courier_status: status, courier_status_code: code, status: doStatus });
    expect(erp.pathsCalled().filter((path) => path.endsWith('/delivered'))).toHaveLength(deliveredCalls);
    expect(await outages()).toEqual([]);
  });

  it('rings the bell for a failed pickup from before staff marked it, and shows one from after that', async () => {
    await courierSays(step('PENDING_PICKUP', 60), step('PICKUP_FAILED', 5));
    const erp = erpWith({});
    await checkNow(erp);
    expect(erp.alerts()).toMatchObject([{ kind: 'COURIER_PROBLEM', doId: DO_1 }]);
    await courierSays(step('PENDING_PICKUP', 60), step('PICKUP_FAILED', 5), step('PICKUP_FAILED', 0));
    await checkNow(erp);
    expect(await savedDo(DO_1)).toMatchObject({ courier_status: 'PROBLEM', courier_status_code: 'PICKUP_FAILED' });
  });

  it.each([
    ['a failed pickup', 'PICKUP_FAILED', 'PROBLEM', 'IN_TRANSIT', 'MARKED_BY_STAFF'],
    ['a pickup', 'PICKED_UP', 'IN_TRANSIT', 'IN_TRANSIT', 'PICKED_UP'],
  ])('takes a late message about %s from before staff marked it the same way', async (_label, code, meaning, status, shownCode) => {
    await owner`INSERT INTO tms.courier_pushes (company_id, courier_code, order_ref, tracking_no, status_code, courier_status, occurred_at, received_at, raw)
      VALUES (1, 'FAKE', 'DO-1', ${TRACKING_NO}, ${code}, ${meaning}, ${hoursAgo(5)}, now() - interval '20 minutes', '{}')`;
    await runTimer(erpWith({}));
    expect(await owner`SELECT id FROM tms.courier_pushes WHERE processed_at IS NULL`).toEqual([]);
    expect(await savedDo(DO_1)).toMatchObject({ courier_status: status, courier_status_code: shownCode });
  });
});
