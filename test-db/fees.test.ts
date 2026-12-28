import { createExecutionContext, createMessageBatch, createScheduledController, getQueueResult } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import spec from '../contracts/tms.openapi.json';
import { CourierErrorKind, Outcome, type ActualFee, type Answer } from '../src/courier/courier';
import { FakeCourier, FakePostcode } from '../src/courier/fake/fake-courier';
import worker, { app } from '../src/index';
import type { StatusMessage } from '../src/statuses/queue';
import { COMPANY_2990 } from '../test/auth/passes';
import { TEST_ACCOUNT, signedPush } from '../test/courier/spx-stand-in';
import { DETAILS, DO_1, DO_2, DO_3, HYPERDRIVE, KL, PG, STAGING, WATCHED, addDraft, book, call, erpWith, noAnswer, owner, queue, resetTables, savedDo, type Erp } from './booking-helpers';

const SPX_NO = 'SPXMY000000000001';
const SPX_LOGIN = {
  SPX_BASE_URL: TEST_ACCOUNT.baseUrl,
  SPX_APP_ID: TEST_ACCOUNT.appId,
  SPX_APP_SECRET: TEST_ACCOUNT.appSecret,
  SPX_USER_ID: String(TEST_ACCOUNT.userId),
  SPX_USER_SECRET: TEST_ACCOUNT.userSecret,
};
const COLLECTED = { do_number: 'HC-DO-1', status: 'IN_TRANSIT', courier_code: 'SPX', courier_order_ref: 'HC-DO-1', courier_tracking_no: SPX_NO, courier_status: 'IN_TRANSIT', courier_status_code: '2001', courier_status_at: '2026-12-20T01:00:00Z', courier_fee_estimate_sen: 1000 };
const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);
const fees = async (id: string) => {
  const { courier_fee_estimate_sen: estimate, courier_fee_actual_sen: actual, courier_billed_weight_g: billed } = (await savedDo(id)) as Record<string, number | null>;
  return { estimate, actual, billed };
};

async function pushFee(fields: object): Promise<StatusMessage> {
  const sent: StatusMessage[] = [];
  const statusQueue = {
    send: (message: StatusMessage) => {
      sent.push(message);
      return Promise.resolve();
    },
  };
  const { headers, body } = signedPush({ order_id: 'HC-DO-1', tracking_no: SPX_NO, id: '1', ...fields });
  const bindings = { ...env, HYPERDRIVE, COMPANIES: [WATCHED], ...SPX_LOGIN, BOOKING_QUEUE: queue, STATUS_QUEUE: statusQueue };
  expect((await app.request('/api/tms/webhooks/spx', { method: 'POST', headers, body }, bindings)).status).toBe(200);
  const [message] = sent;
  if (message === undefined) throw new Error('nothing was queued');
  return message;
}

async function workOn(message: StatusMessage, erp: Erp) {
  const batch = createMessageBatch<StatusMessage>('houzs-tms-status', [{ id: message.pushId, timestamp: Date.now(), attempts: 1, body: message }]);
  await worker.queue(batch, { ...env, HYPERDRIVE, COMPANIES: [WATCHED], ...SPX_LOGIN, BOOKING_QUEUE: queue, ...erp.bindings });
  expect(await getQueueResult(batch, createExecutionContext())).toMatchObject({ explicitAcks: [message.pushId] });
}

const receive = async (fields: object, erp = erpWith({})) => {
  await workOn(await pushFee(fields), erp);
  return erp;
};

const runTimer = async (erp = erpWith({})) => {
  await worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: new Date() }), { ...env, HYPERDRIVE, ...STAGING, COMPANIES: [WATCHED], BOOKING_QUEUE: queue, ...erp.bindings });
  return erp;
};
const makeCheckDue = () => owner`UPDATE tms.settings SET last_status_check_at = NULL`;
const setFirstAsked = (days: number) => owner`UPDATE tms.fee_checks SET first_asked_at = now() - make_interval(days => ${days})`;

beforeEach(resetTables);
afterEach(() => {
  vi.restoreAllMocks();
});

describe("the courier's own fee messages (spx-17)", () => {
  it('shows the fee and the billed weight on the DO', async () => {
    await addDraft(DO_1, COLLECTED);
    const erp = await receive({ latest_shipping_fee: 11.5, latest_chargeable_weight: 2.25 });
    expect(await fees(DO_1)).toEqual({ estimate: 1000, actual: 1150, billed: 2250 });
    expect(await savedDo(DO_1)).toMatchObject({ courier_status: 'IN_TRANSIT', courier_status_code: '2001' });
    expect(erp.alerts()).toEqual([]);
  });

  it('takes the fee that comes with a status', async () => {
    await addDraft(DO_1, COLLECTED);
    await receive({ status_code: '2006', timestamp: Date.UTC(2026, 11, 21) / 1_000, latest_shipping_fee: 11.5 });
    expect(await savedDo(DO_1)).toMatchObject({ courier_status: 'DELIVERING', courier_fee_actual_sen: 1150 });
  });

  it('takes a changed fee, and keeps the weight and the fee that a message leaves out', async () => {
    await addDraft(DO_1, { ...COLLECTED, courier_fee_actual_sen: 1100, courier_billed_weight_g: 2000 });
    await receive({ latest_shipping_fee: 9 });
    expect(await fees(DO_1)).toEqual({ estimate: 1000, actual: 900, billed: 2000 });
    await receive({ latest_shipping_fee: 0 });
    expect(await fees(DO_1)).toEqual({ estimate: 1000, actual: 900, billed: 2000 });
  });

  it.each([
    ['the weight rounds to 0 g', { latest_shipping_fee: 11.5, latest_chargeable_weight: 0.0004 }, { actual: 1150, billed: null }],
    ['the fee rounds to 0 sen', { latest_shipping_fee: 0.004, latest_chargeable_weight: 2 }, { actual: null, billed: null }],
    ['the fee is too large to keep', { latest_shipping_fee: 30_000_000 }, { actual: null, billed: null }],
  ])('keeps the status of a message when %s', async (_label, fields, shown) => {
    await addDraft(DO_1, COLLECTED);
    await receive({ status_code: '2006', timestamp: Date.UTC(2026, 11, 21) / 1_000, ...fields });
    expect(await savedDo(DO_1)).toMatchObject({ courier_status: 'DELIVERING' });
    expect(await fees(DO_1)).toEqual({ estimate: 1000, ...shown });
  });

  it('never lets an older message that is worked on later replace a newer fee', async () => {
    await addDraft(DO_1, COLLECTED);
    const older = await pushFee({ latest_shipping_fee: 9 });
    await owner`UPDATE tms.courier_pushes SET received_at = now() - interval '1 minute'`;
    await receive({ latest_shipping_fee: 11 });
    await workOn(older, erpWith({}));
    expect(await fees(DO_1)).toMatchObject({ actual: 1100 });
  });
});

describe('a fee over 20% above the estimate (spx-17)', () => {
  it('rings the bell once, also when the fee changes again', async () => {
    await addDraft(DO_1, { ...COLLECTED, so_doc_no: 'HC-SO-1' });
    const erp = await receive({ latest_shipping_fee: 15.1 });
    await receive({ latest_shipping_fee: 16 }, erp);
    await runTimer(erp);
    expect(erp.alerts()).toEqual([
      {
        kind: 'COURIER_PROBLEM',
        doId: DO_1,
        title: 'Parcel HC-DO-1: fee over 20%',
        body: 'SPX charged RM 15.10 for parcel HC-DO-1 of HC-SO-1. The estimate was RM 10.00, so it is 51% more. Please check the weight and size with SPX.',
        dedupeKey: `COURIER_PROBLEM:${DO_1}:HIGH_FEE`,
      },
    ]);
  });

  it.each([
    ['one sen over 20%', 1000, 1201, true],
    ['exactly 20%', 1000, 1200, false],
    ['a lower fee', 1000, 500, false],
    ['no estimate', null, 5000, false],
    ['an estimate of 0', 0, 5000, false],
    ['no fee yet', 1000, null, false],
  ])('treats %s the same on the page and for the bell', async (_label, estimate, actual, isHigh) => {
    await addDraft(DO_1, { ...COLLECTED, courier_fee_estimate_sen: estimate, courier_fee_actual_sen: actual });
    quiet();
    const erp = await runTimer();
    const { json } = await call('GET', '/parcels', { erp });
    expect(erp.alerts()).toHaveLength(isHigh ? 1 : 0);
    expect(json).toMatchObject({ salesOrders: [{ parcels: [{ isFeeHigh: isHigh, needsAttention: false }] }] });
  });

  it('says the exact percentage', async () => {
    await addDraft(DO_1, { ...COLLECTED, courier_fee_estimate_sen: 500, courier_fee_actual_sen: 605 });
    quiet();
    expect((await runTimer()).alerts()).toMatchObject([{ body: expect.stringContaining('so it is 21% more.') as string }]);
  });

  it('rings again on the next run after a bell that did not ring', async () => {
    quiet();
    await addDraft(DO_1, { ...COLLECTED, courier_fee_actual_sen: 1500 });
    const erp = await runTimer(erpWith({ alert: noAnswer }));
    erp.rules.alert = null;
    await runTimer(erp);
    await runTimer(erp);
    expect(erp.alerts()).toHaveLength(2);
  });
});

describe('asking for the fees that never came (spx-17)', () => {
  const add = (id: string, columns: object) => addDraft(id, { ...COLLECTED, do_number: `HC-DO-${id.slice(-1)}`, courier_code: 'FAKE', courier_order_ref: `HC-DO-${id.slice(-1)}`, courier_tracking_no: `T-${id.slice(-1)}`, ...columns });
  const courierSays = (answer: Answer<ActualFee | null>) => vi.spyOn(FakeCourier.prototype, 'actualFees').mockImplementation((ids) => Promise.resolve(ids.map((id) => ({ id, result: answer }))));
  const NOT_YET = { outcome: Outcome.OK, value: null } as const;
  const CHARGED = { outcome: Outcome.OK, value: { feeSen: 1100, billedWeightG: null } } as const;
  const DOWN = { outcome: Outcome.FAILED, failure: { kind: CourierErrorKind.SYSTEM, message: 'SPX is down.', rawCode: null, rawReply: null } } as const;

  beforeEach(quiet);

  it('asks for collected and delivered parcels only, and only until it has the fee', async () => {
    await add(DO_1, { status: 'DELIVERED', courier_status: 'DELIVERED', courier_status_code: 'DELIVERED', courier_billed_weight_g: 1500 });
    await add(DO_2, { status: 'LOADED', courier_status: 'PROBLEM', courier_status_code: 'PICKUP_FAILED' });
    await add(DO_3, { status: 'LOADED', courier_status: 'BOOKED', courier_status_code: 'PENDING_PICKUP' });
    const asked = courierSays(CHARGED);
    await runTimer();
    expect(asked.mock.calls).toEqual([[['T-1']]]);
    expect(await fees(DO_1)).toEqual({ estimate: 1000, actual: 1100, billed: 1500 });
    await makeCheckDue();
    await runTimer();
    expect(asked).toHaveBeenCalledOnce();
  });

  it.each([
    ['has not charged', NOT_YET],
    ['is down', DOWN],
  ])('keeps asking at each status check while the courier %s, and stops after 30 days', async (_label, answer) => {
    await add(DO_1, {});
    const asked = courierSays(answer);
    await runTimer();
    await runTimer();
    expect(asked).toHaveBeenCalledOnce();
    await setFirstAsked(29);
    await makeCheckDue();
    await runTimer();
    expect(asked).toHaveBeenCalledTimes(2);
    await setFirstAsked(30);
    await makeCheckDue();
    await runTimer();
    expect(asked).toHaveBeenCalledTimes(2);
    expect(await fees(DO_1)).toMatchObject({ actual: null });
  });

  it('rings the bell in the same run when the fee it found is high', async () => {
    await add(DO_1, {});
    courierSays({ outcome: Outcome.OK, value: { feeSen: 1500, billedWeightG: 3000 } });
    expect((await runTimer()).alerts()).toHaveLength(1);
  });

  it('leaves the fee to a message that came before the courier was asked and still waits', async () => {
    await add(DO_1, {});
    await owner`INSERT INTO tms.courier_pushes (company_id, courier_code, order_ref, tracking_no, fee_actual_sen, raw) VALUES (1, 'FAKE', 'HC-DO-1', 'T-1', 900, '{}')`;
    const asked = courierSays(CHARGED);
    await runTimer();
    expect(asked).toHaveBeenCalledOnce();
    expect(await fees(DO_1)).toMatchObject({ actual: null });
  });

  it('never replaces a fee that a message brought while the courier was asked', async () => {
    await add(DO_1, {});
    vi.spyOn(FakeCourier.prototype, 'actualFees').mockImplementation(async (ids) => {
      await owner`UPDATE scm.delivery_orders SET courier_fee_actual_sen = 1050`;
      return ids.map((id) => ({ id, result: CHARGED }));
    });
    await runTimer();
    expect(await fees(DO_1)).toMatchObject({ actual: 1050 });
  });
});

describe('the estimate before booking (spx-17)', () => {
  const ASKED = spec.paths['/parcels/fee-estimates'].post.requestBody.content['application/json'].example;
  const parcel = (postcode = '40000', changes: object = {}) => ({ warehouseId: KL, recipient: { address: '2 Jalan Contoh', postcode }, details: DETAILS, ...changes });
  const ask = (parcels: object[], options: object = {}) => call('POST', '/parcels/fee-estimates', { erp: erpWith({}), body: { courier: 'SPX', parcels }, ...options });

  it('answers the contract example, and saves nothing', async () => {
    expect(await call('POST', '/parcels/fee-estimates', { erp: erpWith({}), body: ASKED })).toEqual({ status: 200, json: spec.paths['/parcels/fee-estimates'].post.responses['200'].content['application/json'].example });
    expect(await owner`SELECT 1 FROM tms.fake_courier_orders`).toEqual([]);
  });

  it('gives the same fee that the DO gets when it is booked', async () => {
    const { json } = await ask([parcel()]);
    await addDraft(DO_1, {});
    const [booked] = await book(erpWith({}), [DO_1], DETAILS);
    expect(json).toEqual({ estimates: [{ feeSen: booked?.feeEstimateSen, problem: null }] });
  });

  it('answers in the order sent, and says for each parcel why it has no fee', async () => {
    quiet();
    const { status, json } = await ask([parcel(FakePostcode.COURIER_DOWN), parcel(), parcel('40000', { warehouseId: PG }), parcel('40000', { recipient: { address: null, postcode: null } }), parcel(FakePostcode.NOT_COVERED)]);
    expect(status).toBe(200);
    expect(json).toEqual({
      estimates: [
        { feeSen: null, problem: 'The courier cannot be reached.' },
        { feeSen: 950, problem: null },
        { feeSen: null, problem: 'The sending warehouse has no sender details. Fill them in on the courier settings page.' },
        { feeSen: null, problem: 'Customer address is missing. Customer postcode must be 5 digits.' },
        { feeSen: null, problem: 'The courier does not deliver to this postcode.' },
      ],
    });
  });

  it('stops asking when the courier prices none of six parcels', async () => {
    quiet();
    const asked = vi.spyOn(FakeCourier.prototype, 'estimateFees');
    const { json } = await ask(Array.from({ length: 20 }, () => parcel(FakePostcode.COURIER_DOWN)));
    expect(asked).toHaveBeenCalledOnce();
    expect(json['estimates']).toEqual(Array.from({ length: 20 }, () => ({ feeSen: null, problem: 'The courier cannot be reached.' })));
  });

  it('goes on after one failure of the courier among parcels that are wrong themselves, and stops after six', async () => {
    quiet();
    const asked = vi.spyOn(FakeCourier.prototype, 'estimateFees');
    const badGroup = [...Array.from({ length: 5 }, () => parcel('1')), parcel(FakePostcode.COURIER_DOWN)];
    const { json } = await ask([...badGroup, parcel(), ...Array.from({ length: 5 }, () => parcel('1')), ...Array.from({ length: 6 }, () => badGroup).flat(), parcel()]);
    const estimates = json['estimates'] as unknown[];
    expect(estimates[6]).toEqual({ feeSen: 950, problem: null });
    expect(asked).toHaveBeenCalledTimes(8);
    expect(estimates.at(-1)).toEqual({ feeSen: null, problem: 'The courier cannot be reached.' });
  });

  it('goes on after six parcels that are wrong themselves', async () => {
    const { json } = await ask([...Array.from({ length: 6 }, () => parcel('1')), parcel()]);
    expect((json['estimates'] as unknown[]).at(-1)).toEqual({ feeSen: 950, problem: null });
  });

  it('needs Courier manage, and a company with a courier', async () => {
    expect((await ask([parcel()], { capabilities: ['scm.do.courier_view'] })).status).toBe(403);
    expect((await ask([parcel()], { companyId: COMPANY_2990.id })).status).toBe(503);
    expect((await ask([])).status).toBe(400);
  });
});
