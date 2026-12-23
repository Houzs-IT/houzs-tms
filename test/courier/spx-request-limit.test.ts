import { afterEach, describe, expect, it, vi } from 'vitest';
import { Outcome } from '../../src/courier/courier';
import { RequestLimit } from '../../src/courier/spx/request-limit';
import { SpxCourier } from '../../src/courier/spx/spx-courier';
import { firstSlot, orderFor, valueOf } from './courier-contract';
import { HeldFetch } from './held-fetch';
import { SpxStandIn, TEST_ACCOUNT } from './spx-stand-in';

const MOST_AT_ONCE = 6;
const NOW = new Date('2026-12-22T01:00:00Z');
const ANY_SLOT = { start: new Date('2026-12-22T02:00:00Z'), end: new Date('2026-12-22T11:00:00Z') };

function setUp(isHeld: (body: string) => boolean) {
  const spx = new SpxStandIn();
  const held = new HeldFetch({ answerWith: spx.fetch, isHeld });
  let now = NOW;
  const courier = new SpxCourier({ account: TEST_ACCOUNT, fetch: held.fetch, now: () => now });
  return {
    spx,
    held,
    courier,
    setNow: (time: Date) => {
      now = time;
    },
  };
}

const parcels = (count: number) =>
  Array.from({ length: count }, (_unused, index) => orderFor(`REF-${String(index)}`, ANY_SLOT, { weightG: 1_000 + index * 10 }));

const priceByWeight = (spx: SpxStandIn) =>
  spx.replies.set('batch_check_order', ({ orders }) =>
    Response.json({ ret_code: 0, data: { orders: orders.map(({ parcel_info }) => ({ estimated_shipping_fee: parcel_info.parcel_weight })) } }),
  );

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SPX requests at the same time (D24)', () => {
  it('prices 100 parcels with at most 6 open requests, each answer with its own parcel', async () => {
    const { spx, held, courier } = setUp(() => true);
    priceByWeight(spx);
    const estimates = courier.estimateFees(parcels(100));
    await held.answerLastFirst(100, MOST_AT_ONCE);
    const results = await estimates;
    expect(held.mostOpen).toBe(MOST_AT_ONCE);
    expect(results.map(({ id, result }) => [id, valueOf(result)])).toEqual(parcels(100).map(({ orderRef }, index) => [orderRef, 100 + index]));
  });

  it('sends orders one by one after a refused batch with at most 6 open requests', async () => {
    const { spx, held, courier } = setUp((body) => body.includes('"orders":['));
    let batches = 0;
    spx.replies.set('batch_create_order', ({ orders }) => {
      batches += 1;
      if (orders.length > 1) return Response.json({ ret_code: 11001, message: 'bad field', data: null });
      return Response.json({ ret_code: 0, data: { orders: orders.map(({ order_id }) => ({ order_id, tracking_no: `T-${order_id}`, estimated_shipping_fee: 8 })) } });
    });
    const slot = await firstSlot(courier);
    const orders = parcels(20).map((order) => ({ ...order, pickupSlot: slot }));
    const created = courier.createOrders(orders);
    await (await held.next()).answer();
    await held.answerLastFirst(20, MOST_AT_ONCE);
    const results = await created;
    expect(batches).toBe(21);
    expect(held.mostOpen).toBe(MOST_AT_ONCE);
    expect(results.map(({ id, result }) => [id, valueOf(result).trackingNo])).toEqual(orders.map(({ orderRef }) => [orderRef, `T-${orderRef}`]));
  });

  it('still sends the waiting requests after the first six fail', async () => {
    const { held, courier } = setUp(() => true);
    const estimates = courier.estimateFees(parcels(12));
    for (const request of await held.take(MOST_AT_ONCE)) request.fail();
    for (const request of await held.take(MOST_AT_ONCE)) await request.answer();
    const outcomes = (await estimates).map(({ result }) => result.outcome);
    expect(outcomes).toEqual([...Array<Outcome>(6).fill(Outcome.FAILED), ...Array<Outcome>(6).fill(Outcome.OK)]);
    expect(held.mostOpen).toBe(MOST_AT_ONCE);
  });

  it('starts the time stamp and the time limit of a waiting request only when it is sent', async () => {
    const { held, courier, setNow } = setUp(() => true);
    const timeLimit = vi.spyOn(AbortSignal, 'timeout');
    const estimates = courier.estimateFees(parcels(7));
    const [first, ...others] = await held.take(MOST_AT_ONCE);
    expect(timeLimit).toHaveBeenCalledTimes(MOST_AT_ONCE);
    setNow(new Date(NOW.getTime() + 40_000));
    await first?.answer();
    const last = await held.next();
    expect(timeLimit).toHaveBeenCalledTimes(MOST_AT_ONCE + 1);
    expect(last.headers.get('timestamp')).toBe(String(NOW.getTime() / 1_000 + 40));
    for (const request of [...others, last]) await request.answer();
    expect((await estimates).every(({ result }) => result.outcome === Outcome.OK)).toBe(true);
  });
});

describe('RequestLimit', () => {
  it.each([
    ['rejects', () => Promise.reject(new Error('broken'))],
    [
      'throws at once',
      () => {
        throw new Error('broken');
      },
    ],
  ] satisfies [string, () => Promise<never>][])('gives the place to the next task when one %s', async (_label, broken) => {
    const limit = new RequestLimit(1);
    const results = await Promise.allSettled([limit.run(broken), limit.run(broken), limit.run(() => Promise.resolve('done'))]);
    expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected', 'fulfilled']);
  });
});
