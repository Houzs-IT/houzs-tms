import { createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { BEING_BOOKED, DETAILS, DO_1, FINISH_ONLY, HYPERDRIVE, MADE_AT, STAGING, WATCHED, TRACKING_NO, addCourierOrder, addDraft, addManyDrafts, deliver, erpWith, fullQueue, jobOf, messageOf, noAnswer, owner, pressBook, queue, queued, resetTables, savedDo, type ErpRules } from './booking-helpers';

const MOST_CALLS_OF_ONE_RUN = 31;
const NO_PILLOW = 'SO-1 has no Pillow left to deliver.';
const PICKUP = { courier_pickup_slot_start: '2026-12-25T01:00:00.000Z', courier_pickup_slot_end: '2026-12-25T10:00:00.000Z' };
const refuseAll = (doIds: string[]) => Response.json({ deliveryOrders: doIds.map((doId) => ({ doId, confirmed: false, refusal: { error: 'over_remaining', message: NO_PILLOW } })) });
const RED = { courier_last_error_kind: 'SYSTEM', courier_last_error_msg: 'x' };

function erpBehindServiceBinding(rules: Partial<ErpRules>) {
  const erp = erpWith(rules);
  const { HOUZS_ERP } = erp.bindings;
  const run = { calls: 0, refused: 0 };
  const fetchLimited: typeof fetch = (input, init) => {
    run.calls += 1;
    if (run.calls <= MOST_CALLS_OF_ONE_RUN && HOUZS_ERP !== undefined) return HOUZS_ERP.fetch(input, init);
    run.refused += 1;
    return Promise.reject(new Error('Too many Worker invocations.'));
  };
  const startRun = () => {
    run.calls = 0;
  };
  return { ...erp, bindings: { ...erp.bindings, HOUZS_ERP: { fetch: fetchLimited } }, startRun, refused: () => run.refused };
}

type LimitedErp = ReturnType<typeof erpBehindServiceBinding>;

const runTimer = (erp: LimitedErp, settings: object = {}) => {
  erp.startRun();
  return worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: new Date() }), { ...env, HYPERDRIVE, ...STAGING, COMPANIES: [WATCHED], BOOKING_QUEUE: queue, ...erp.bindings, ...settings });
};

const countDos = async (where: object) => (await owner`SELECT count(*)::int AS dos FROM scm.delivery_orders WHERE ${Object.entries(where).reduce((all, [column, value]) => owner`${all} AND ${owner(column)} = ${value as string}`, owner`true`)}`)[0]?.['dos'] as number;

const addBooked = (count: number, statusCodes: string[]) =>
  addManyDrafts(count, (n) => ({ courier_code: 'FAKE', courier_order_ref: `DO-${String(n)}`, courier_tracking_no: `TEST${String(n).padStart(12, '0')}`, courier_status: 'BOOKED', ...PICKUP, ...RED })).then(async (doIds) => {
    const history = statusCodes.map((statusCode, day) => ({ statusCode, occurredAt: `2026-12-${String(20 + day)}T01:00:00.000Z` }));
    await owner`INSERT INTO tms.fake_courier_orders (company_id, order_ref, tracking_no, recipient_postcode, weight_g, billed_weight_g, history)
      SELECT 1, 'DO-' || n, 'TEST' || lpad(n::text, 12, '0'), '50000', 1500, 1500, ${owner.json(history)} FROM generate_series(0, ${count - 1}) n`;
    return doIds;
  });

const pressOneByOne = async (doIds: string[], minutesAgo: number) => {
  const [first] = doIds;
  if (first === undefined) return;
  const { job } = await pressBook(erpWith({}), [first], { details: null, settings: {} });
  for (const doId of doIds.slice(1)) {
    await owner`INSERT INTO tms.booking_jobs SELECT (jsonb_populate_record(j, jsonb_build_object('id', gen_random_uuid(), 'request', jsonb_set(j.request, '{parcels,0,doId}', to_jsonb(${doId}::text))))).* FROM tms.booking_jobs j WHERE j.id = ${job.jobId}`;
  }
  await owner`UPDATE tms.booking_jobs SET created_at = now() - make_interval(mins => ${minutesAgo})`;
  queued.length = 0;
};

function reverseWhatIsShuffled(): void {
  let next = 1;
  vi.spyOn(Math, 'random').mockImplementation(() => (next /= 2));
}

const openJobs = async () => (await owner`SELECT 1 FROM tms.booking_jobs WHERE finished_at IS NULL`).length;

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(Math, 'random').mockReturnValue(0.999);
  await resetTables();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('one run makes no more ERP calls than Cloudflare allows (D19)', { timeout: 20_000 }, () => {
  it('leaves what is left of a press for the next delivery, and books all of it but the one that fails', async () => {
    const doIds = await addManyDrafts(20, () => ({}));
    const erp = erpBehindServiceBinding({});
    const { job } = await pressBook(erp, doIds, { details: null, settings: {} });
    await owner`ALTER TABLE scm.delivery_orders ADD CONSTRAINT cut_off CHECK (do_number <> 'DO-3' OR courier_order_ref IS NULL)`;
    try {
      erp.startRun();
      await deliver(messageOf(job), erp, {});
      const first = await jobOf(job.jobId);
      expect(first.finishedAt).toBeNull();
      expect(new Set(first.parcels.map(({ result }) => result))).toEqual(new Set(['BOOKED']));
      expect(await countDos({ courier_last_error_kind: 'SYSTEM' })).toBe(0);
      erp.startRun();
      await deliver(messageOf(job), erp, {});
    } finally {
      await owner`ALTER TABLE scm.delivery_orders DROP CONSTRAINT cut_off`;
    }
    expect((await jobOf(job.jobId)).parcels).toHaveLength(19);
    expect([await countDos({ status: 'LOADED' }), erp.refused()]).toEqual([19, 0]);
  });

  it('leaves it to the timer when the queue did not take the press', async () => {
    const doIds = await addBooked(32, ['PENDING_PICKUP', 'PICKED_UP']);
    const erp = erpBehindServiceBinding({});
    const { status, job } = await pressBook(erp, doIds, { details: null, settings: { BOOKING_QUEUE: fullQueue } });
    expect([status, job.finishedAt, erp.refused()]).toEqual([200, null, 0]);
    expect(new Set(job.parcels.map(({ result }) => result))).toEqual(new Set(['BOOKED']));
  });

  it('keeps what is left of a press for that press, never for an earlier one with old details', async () => {
    const doIds = await addManyDrafts(20, () => ({}));
    const earlier = await pressBook(erpWith({}), doIds, { details: { ...DETAILS, weightG: 900 }, settings: {} });
    const erp = erpBehindServiceBinding({});
    await owner`ALTER TABLE scm.delivery_orders ADD CONSTRAINT cut_off CHECK (do_number <> 'DO-3' OR courier_order_ref IS NULL)`;
    try {
      const { job } = await pressBook(erp, doIds, { details: { ...DETAILS, weightG: 2_000 }, settings: { BOOKING_QUEUE: fullQueue } });
      expect(job.finishedAt).toBeNull();
      expect(new Set(job.parcels.map(({ result }) => result))).toEqual(new Set(['BOOKED']));
      await deliver(messageOf(earlier.job), erpWith({}), {});
      await owner`UPDATE tms.booking_jobs SET created_at = now() - interval '16 minutes' WHERE id = ${job.jobId}`;
      await runTimer(erp);
      await deliver(messageOf(job), erpWith({}), {});
      expect((await jobOf(job.jobId)).parcels).toHaveLength(19);
    } finally {
      await owner`ALTER TABLE scm.delivery_orders DROP CONSTRAINT cut_off`;
    }
    expect([await countDos({ status: 'LOADED' }), await countDos({ courier_weight_g: 2_000 })]).toEqual([19, 19]);
  });

  it.each([
    ['were collected', ['PENDING_PICKUP', 'PICKED_UP'], {}],
    ['must be cancelled', ['PENDING_PICKUP'], { confirm: refuseAll }],
  ])('does not say that parcels are being booked when they %s and "Try again now" could not do all of them', async (_what, statusCodes, rules) => {
    const doIds = await addBooked(32, statusCodes);
    const { job } = await pressBook(erpBehindServiceBinding(rules), doIds, { details: null, settings: { BOOKING_QUEUE: fullQueue }, newOrder: FINISH_ONLY });
    expect(job.finishedAt).toBeNull();
    expect(job.parcels.map(({ error }) => error?.message)).not.toContain(BEING_BOOKED);
  });

  it('tells the ERP about many collected parcels in several runs', async () => {
    await addBooked(32, ['PENDING_PICKUP', 'PICKED_UP']);
    const erp = erpBehindServiceBinding({});
    await runTimer(erp);
    const first = await countDos({ status: 'IN_TRANSIT' });
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(32);
    expect(await countDos({ status: 'DRAFT', courier_last_error_msg: 'x' })).toBe(32 - first);
    await runTimer(erp);
    expect([await countDos({ status: 'IN_TRANSIT' }), erp.refused()]).toEqual([32, 0]);
  });

  it('keeps enough calls to confirm every new parcel beside many collected ones', async () => {
    await addBooked(100, ['PENDING_PICKUP']);
    await owner`UPDATE tms.fake_courier_orders SET history = history || ${owner.json([{ statusCode: 'PICKED_UP', occurredAt: '2026-12-21T01:00:00.000Z' }])} WHERE split_part(order_ref, '-', 2)::int < 35`;
    const erp = erpBehindServiceBinding({});
    await runTimer(erp);
    const collected = await countDos({ status: 'IN_TRANSIT' });
    expect([await countDos({ status: 'LOADED' }), collected > 0 && collected < 35, erp.refused()]).toEqual([65, true, 0]);
    await runTimer(erp);
    expect([await countDos({ status: 'IN_TRANSIT' }), erp.refused()]).toEqual([35, 0]);
  });

  it('keeps the reason of every parcel that must be cancelled, and rings about each in the end', async () => {
    await addBooked(32, ['PENDING_PICKUP']);
    const erp = erpBehindServiceBinding({ confirm: refuseAll });
    await runTimer(erp);
    expect(await countDos({ courier_status: 'CANCELLED', courier_cancel_reason: NO_PILLOW })).toBe(32);
    for (let run = 0; run < 3; run += 1) await runTimer(erp);
    expect([await countDos({ status: 'CANCELLED', courier_cancel_reason: NO_PILLOW }), new Set(erp.alerts().map((alert) => JSON.stringify(alert))).size, erp.refused()]).toEqual([32, 32, 0]);
  });

  describe('beside many parcels that the courier cancelled and the ERP does not take', () => {
    const NOT_IN_ERP = 'The courier order is cancelled, but the ERP is not updated yet. The TMS will try again by itself.';
    const BOOKED = { courier_code: 'FAKE', courier_order_ref: 'DO-1', courier_tracking_no: TRACKING_NO, courier_status: 'BOOKED', ...PICKUP, ...RED };

    beforeEach(async () => {
      await addManyDrafts(40, (n) => ({
        status: 'LOADED',
        do_number: `DO-C${String(n)}`,
        courier_code: 'FAKE',
        courier_order_ref: `DO-C${String(n)}`,
        courier_tracking_no: `CANC${String(n).padStart(12, '0')}`,
        courier_status: 'CANCELLED',
        courier_cancelled_at: MADE_AT,
        courier_cancel_reason: 'x',
        courier_last_error_kind: 'SYSTEM',
        courier_last_error_msg: NOT_IN_ERP,
      }));
      await addDraft(DO_1, BOOKED);
    });

    it.each([
      ['confirms a new parcel', ['PENDING_PICKUP'], 'LOADED'],
      ['tells the ERP about a collected parcel', ['PENDING_PICKUP', 'PICKED_UP'], 'IN_TRANSIT'],
    ])('%s', async (_what, statusCodes, status) => {
      await addCourierOrder('DO-1', ...statusCodes);
      const erp = erpBehindServiceBinding({ cancel: noAnswer });
      await runTimer(erp);
      expect(await savedDo(DO_1)).toMatchObject({ status, courier_last_error_kind: null });
      expect([await countDos({ courier_last_error_msg: NOT_IN_ERP }), erp.refused()]).toEqual([40, 0]);
    });
  });

  it('does the last try of many lost bookings over several runs, and gives none up for it', async () => {
    await pressOneByOne(await addManyDrafts(14, () => ({})), 61);
    const erp = erpBehindServiceBinding({});
    await runTimer(erp);
    expect(await openJobs()).toBeGreaterThan(0);
    expect([await countDos({ courier_last_error_kind: 'SYSTEM' }), erp.alerts()]).toEqual([0, []]);
    await runTimer(erp);
    expect([await openJobs(), await countDos({ status: 'LOADED' }), erp.refused()]).toEqual([0, 14, 0]);
  });

  it('gives lost bookings their turn beside parcels that use up the calls of every run', async () => {
    await addBooked(32, ['PENDING_PICKUP', 'PICKED_UP']);
    await addDraft(DO_1, { do_number: 'DO-A' });
    await pressOneByOne([DO_1], 61);
    const erp = erpBehindServiceBinding({ shipped: () => Response.json({ error: 'wrong_status', message: 'x' }, { status: 409 }) });
    await runTimer(erp);
    expect(await openJobs()).toBe(1);
    reverseWhatIsShuffled();
    await runTimer(erp);
    expect([await openJobs(), erp.refused()]).toEqual([0, 0]);
  });
});
