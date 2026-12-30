import { describe, expect, it } from 'vitest';
import { CourierErrorKind, CourierStatus, FindBy, Outcome, PushOutcome, type CourierOrder } from '../../src/courier/courier';
import { spxAccountFrom } from '../../src/courier/spx/account';
import { signedHeaders } from '../../src/courier/spx/client';
import { refusalFrom } from '../../src/courier/spx/errors';
import { SpxCourier } from '../../src/courier/spx/spx-courier';
import { SpxStatusCode } from '../../src/courier/spx/statuses';
import { book, firstSlot, itBehavesLikeACourier, onlyResult, orderFor, valueOf } from './courier-contract';
import { SpxStandIn, StandInPostcode, TEST_ACCOUNT, signedPush } from './spx-stand-in';

const NOW = new Date('2026-12-22T01:00:00Z');

function setUp() {
  const spx = new SpxStandIn();
  return { spx, courier: new SpxCourier({ account: TEST_ACCOUNT, fetch: spx.fetch, now: () => NOW }) };
}

const goingTo = (postcode: string) => ({ recipient: { name: 'Test Customer', phone: '0123456789', address: '2 Jalan Contoh', postcode } });

const reply = (ret_code: number, data: unknown) => () => Response.json({ ret_code, message: 'x', data });

const CODE_FOR: Partial<Record<CourierStatus, SpxStatusCode>> = {
  [CourierStatus.IN_TRANSIT]: SpxStatusCode.IN_TRANSIT,
  [CourierStatus.DELIVERED]: SpxStatusCode.DELIVERED,
};

itBehavesLikeACourier('SpxCourier', () => {
  const { spx, courier } = setUp();
  return {
    courier,
    notCovered: goingTo(StandInPostcode.NOT_COVERED),
    courierDown: goingTo(StandInPostcode.LOGIN_REFUSED),
    replyLost: goingTo(StandInPostcode.REPLY_LOST),
    moveTo: (trackingNo, status) => Promise.resolve(spx.move(trackingNo, CODE_FOR[status] ?? '')),
    failPickup: (trackingNo) => Promise.resolve(spx.move(trackingNo, SpxStatusCode.PICKUP_FAILED)),
  };
});

describe('SPX requests', () => {
  it("signs SPX's published test data to SPX's published result", async () => {
    const account = { ...TEST_ACCOUNT, appId: '100000', appSecret: 'H25HY53GO4BA2GQ' };
    const body = '{"user_id":239404781503925,"user_secret":"85f0d570-a265-4d9d-857e-b30aa57c4fbe","service_type":1}';
    const headers = await signedHeaders(account, body, '1677918414', '926611981');
    expect(headers.get('check-sign')).toBe('97e21b23940e4ddc96fb4d2474f02425353d2b0e23aee384f3f94c3d0b9ba17d');
  });

  it('calls fetch as a plain function, because Cloudflare refuses it as a method', async () => {
    const spx = new SpxStandIn();
    const strictFetch = function (this: unknown, ...request: Parameters<typeof fetch>) {
      if (this !== undefined) throw new TypeError('Illegal invocation');
      return spx.fetch(...request);
    } as typeof fetch;
    const courier = new SpxCourier({ account: TEST_ACCOUNT, fetch: strictFetch, now: () => NOW });
    expect((await courier.pickupSlots()).outcome).toBe(Outcome.OK);
  });

  it("sends the order in SPX's fields and units, with the slot values SPX offered", async () => {
    const { spx, courier } = setUp();
    await book(courier, 'REF-1', { weightG: 1_500, lengthMm: 605, widthMm: 300, heightMm: null, declaredValueSen: 5_990 });
    const sent = spx.requests.find(({ action }) => action === 'batch_create_order')?.body.orders;
    expect(sent).toEqual([
      {
        order_id: 'REF-1',
        base_info: { service_type: 1 },
        sender_info: { sender_name: 'Test Warehouse', sender_phone: '0312345678', sender_detail_address: '1 Jalan Ujian', sender_post_code: '40000' },
        fulfillment_info: { payment_role: 1, cod_collection: 0, collect_type: 1, pickup_time: 1_797_926_400, pickup_time_range_id: 7 },
        deliver_info: { deliver_name: 'Test Customer', deliver_phone: '60123456789', deliver_detail_address: '2 Jalan Contoh', deliver_post_code: '50000' },
        parcel_info: {
          parcel_weight: 1.5,
          parcel_length: 60.5,
          parcel_width: 30,
          parcel_item_name: 'Pillow x2',
          parcel_item_quantity: 2,
          parcel_value: 59.9,
        },
        return_info: { return_name: 'Test Warehouse', return_phone: '0312345678', return_detail_address: '1 Jalan Ujian', return_post_code: '40000' },
      },
    ]);
  });

  it('asks for a price without the names and phones', async () => {
    const { spx, courier } = setUp();
    expect(valueOf(onlyResult(await courier.estimateFees([orderFor('REF-1', await firstSlot(courier), {})])))).toBe(950);
    const sent = JSON.stringify(spx.requests.at(-1)?.body.orders);
    expect(sent).not.toMatch(/Test Customer|60123456789|Test Warehouse|0312345678|Pillow/);
  });

  it('reads pickup slots in Malaysian time, earliest first', async () => {
    const [first] = valueOf(await setUp().courier.pickupSlots());
    expect(first).toEqual({ start: new Date('2026-12-22T02:00:00Z'), end: new Date('2026-12-22T11:00:00Z') });
  });

  it('fails when a pickup slot cannot be read, instead of hiding it', async () => {
    const { spx, courier } = setUp();
    spx.replies.set('get_pickup_time', reply(0, [{ date: '22-12-2026', pickup_time: 1, slots: [{ pickup_time_range_id: 1, pickup_time_range: 'morning' }] }]));
    expect(await courier.pickupSlots()).toMatchObject({ outcome: Outcome.FAILED, failure: { kind: CourierErrorKind.SYSTEM } });
  });
});

describe('SPX batches', () => {
  it('splits 101 orders into 100 and 1, and answers for all of them in order', async () => {
    const { spx, courier } = setUp();
    const slot = await firstSlot(courier);
    const orders = Array.from({ length: 101 }, (_unused, index) => orderFor(`REF-${String(index)}`, slot, {}));
    const results = await courier.createOrders(orders);
    expect(results.map(({ id }) => id)).toEqual(orders.map(({ orderRef }) => orderRef));
    expect(results.every(({ result }) => result.outcome === Outcome.OK)).toBe(true);
    const sizes = spx.requests.filter(({ action }) => action === 'batch_create_order').map(({ body }) => body.orders.length);
    expect(sizes).toEqual([100, 1]);
  });

  it('books once when the same order ref is in the batch twice', async () => {
    const { courier } = setUp();
    const order = orderFor('REF-1', await firstSlot(courier), {});
    const results = await courier.createOrders([order, order, { ...order }]);
    expect(results.map(({ result }) => result.outcome)).toEqual([Outcome.OK, Outcome.NOT_SURE, Outcome.NOT_SURE]);
  });

  it('sends the orders one by one when SPX refuses a whole batch for one bad field', async () => {
    const { spx, courier } = setUp();
    spx.replies.set('batch_create_order', ({ orders }) =>
      orders.some(({ order_id }) => order_id === 'BAD')
        ? Response.json({ ret_code: 11001, message: 'phone is not valid', data: null })
        : Response.json({ ret_code: 0, data: { orders: orders.map(({ order_id }) => ({ order_id, tracking_no: `T-${order_id}`, estimated_shipping_fee: 8 })) } }),
    );
    const slot = await firstSlot(courier);
    const results = await courier.createOrders(['REF-1', 'BAD', 'REF-3'].map((ref) => orderFor(ref, slot, {})));
    expect(results.map(({ result }) => result.outcome)).toEqual([Outcome.OK, Outcome.FAILED, Outcome.OK]);
  });

  it('prints 30 labels and says the rest need another batch', async () => {
    const { spx, courier } = setUp();
    const slot = await firstSlot(courier);
    const booked = await courier.createOrders(Array.from({ length: 31 }, (_unused, index) => orderFor(`REF-${String(index)}`, slot, {})));
    const trackingNos = booked.map(({ result }) => valueOf(result).trackingNo);
    const { file, failures } = await courier.labels(trackingNos);
    expect(file).not.toBeNull();
    expect(failures).toMatchObject([{ trackingNo: trackingNos[30], failure: { kind: CourierErrorKind.DATA } }]);
    expect(spx.requests.at(-1)?.body.tracking_no_list).toHaveLength(30);
  });
});

describe('SPX answers that leave a doubt', () => {
  const lostOrBroken: [string, () => Response][] = [
    ['an internal SPX error', reply(99001, null)],
    ['a page that is not JSON', () => new Response('<html>Bad gateway</html>', { status: 502 })],
    ['an answer that leaves the parcel out', reply(0, { orders: [], fail_list: [] })],
    ['a booking without a tracking number', reply(0, { orders: [{ order_id: 'REF-1', estimated_shipping_fee: 8 }], fail_list: [] })],
    ['an internal error for this parcel', reply(0, { orders: [], fail_list: [{ order_id: 'REF-1', ret_code: 99004 }] })],
  ];

  it.each(lostOrBroken)('is not sure about a create after %s', async (_label, answer) => {
    const { spx, courier } = setUp();
    spx.replies.set('batch_create_order', answer);
    expect(onlyResult(await courier.createOrders([orderFor('REF-1', await firstSlot(courier), {})])).outcome).toBe(Outcome.NOT_SURE);
  });

  it('is not sure about a refused create when SPX cannot be asked whether it has the order', async () => {
    const { spx, courier } = setUp();
    spx.replies.set('batch_search_order', reply(99001, null));
    const result = onlyResult(await courier.createOrders([orderFor('REF-1', await firstSlot(courier), goingTo(StandInPostcode.NOT_COVERED))]));
    expect(result).toMatchObject({ outcome: Outcome.NOT_SURE, failure: { rawCode: '10019' } });
  });

  it.each([
    ['too heavy', { weightG: 30_001 }],
    ['to a postcode SPX does not cover', goingTo(StandInPostcode.NOT_COVERED)],
  ] satisfies [string, Partial<CourierOrder>][])('is not sure about a used order ref sent again %s', async (_label, changes) => {
    const { courier } = setUp();
    await book(courier, 'REF-1', {});
    expect(onlyResult(await courier.createOrders([orderFor('REF-1', await firstSlot(courier), changes)])).outcome).toBe(Outcome.NOT_SURE);
  });

  it('sends nothing to book when the pickup times cannot be read', async () => {
    const { spx, courier } = setUp();
    const slot = await firstSlot(courier);
    spx.replies.set('get_pickup_time', reply(13301, null));
    expect(onlyResult(await courier.createOrders([orderFor('REF-1', slot, {})])).outcome).toBe(Outcome.FAILED);
    expect(spx.actions()).not.toContain('batch_create_order');
  });

  it('is not sure about a cancel when the reply is lost', async () => {
    const { spx, courier } = setUp();
    const trackingNo = await book(courier, 'REF-1', {});
    spx.replies.set('batch_cancel_order', () => {
      throw new TypeError('connection reset');
    });
    expect(onlyResult(await courier.cancelOrders([trackingNo])).outcome).toBe(Outcome.NOT_SURE);
  });

  it('says a parcel SPX does not have is not found, for a find, a cancel and a fee', async () => {
    const { courier } = setUp();
    expect(onlyResult(await courier.findOrders(FindBy.TRACKING_NO, ['NOPE']))).toEqual({ outcome: Outcome.OK, value: null });
    const missing = { outcome: Outcome.FAILED, failure: { kind: CourierErrorKind.DATA } };
    expect(onlyResult(await courier.cancelOrders(['NOPE']))).toMatchObject(missing);
    expect(onlyResult(await courier.actualFees(['NOPE']))).toMatchObject(missing);
  });

  it('fails a find when SPX cannot be asked, instead of saying there is no such order', async () => {
    const { spx, courier } = setUp();
    spx.replies.set('batch_search_order', reply(99004, null));
    expect(onlyResult(await courier.findOrders(FindBy.ORDER_REF, ['REF-1'])).outcome).toBe(Outcome.FAILED);
  });
});

const tracked = (fields: Record<string, unknown>) => reply(0, { orders: [{ order_id: 'REF-1', tracking_no: 'T1', ...fields }], fail_list: [] });

describe('SPX history, fees and labels', () => {
  async function historyOf(fields: Record<string, unknown>) {
    const { spx, courier } = setUp();
    spx.replies.set('batch_search_order', tracked(fields));
    return valueOf(onlyResult(await courier.findOrders(FindBy.TRACKING_NO, ['T1'])))?.history.map(({ statusCode, occurredAt }) => [statusCode, occurredAt?.getTime() ?? null]);
  }

  it('gives the current status no time when SPX has no route yet, as it may just after a create', async () => {
    expect(await historyOf({ status_code: '1001', routes: [] })).toEqual([['1001', null]]);
  });

  it('says what an order was made with, in our units, and null for what SPX leaves out', async () => {
    const { spx, courier } = setUp();
    const booked = async () => valueOf(onlyResult(await courier.findOrders(FindBy.TRACKING_NO, ['T1'])))?.booked;
    const midnightOf24DecInMalaysia = Date.UTC(2026, 11, 23, 16) / 1_000;
    spx.replies.set('batch_search_order', tracked({ status_code: '1001', fulfillment_info: { pickup_time: midnightOf24DecInMalaysia }, parcel_info: { parcel_weight: 1.5, parcel_length: 30, parcel_width: 0, parcel_value: 118 } }));
    expect(await booked()).toEqual({ pickupDate: '2026-12-24', weightG: 1500, lengthMm: 300, widthMm: null, heightMm: null, declaredValueSen: 11800 });
    spx.replies.set('batch_search_order', tracked({ status_code: '1001', fulfillment_info: { pickup_time: midnightOf24DecInMalaysia * 1_000 } }));
    expect(await booked()).toEqual({ pickupDate: null, weightG: null, lengthMm: null, widthMm: null, heightMm: null, declaredValueSen: null });
  });

  it('gives the current status the time of the last route when it has none of its own, and says so', async () => {
    const { spx, courier } = setUp();
    const routes = [
      { status_code: '2006', timestamp: 100 },
      { status_code: '3001', timestamp: 1_798_041_600_000 },
    ];
    spx.replies.set('batch_search_order', tracked({ status_code: '3001', routes }));
    expect(valueOf(onlyResult(await courier.findOrders(FindBy.TRACKING_NO, ['T1'])))?.history).toMatchObject([
      { statusCode: '2006', occurredAt: new Date(100_000), isTimeExact: true },
      { statusCode: '3001', occurredAt: new Date(100_000), isTimeExact: false },
    ]);
  });

  it('puts the current status last when two routes have the same time', async () => {
    const routes = [
      { status_code: '4001', timestamp: 100 },
      { status_code: '2006', timestamp: 100 },
    ];
    expect(await historyOf({ status_code: '4001', routes })).toEqual([
      ['2006', 100_000],
      ['4001', 100_000],
    ]);
  });

  it('keeps a code nobody knows, with no status of ours (D5)', async () => {
    const { spx, courier } = setUp();
    spx.replies.set('batch_search_order', tracked({ status_code: 8888, routes: [{ status_code: 8888, timestamp: 100 }] }));
    const found = valueOf(onlyResult(await courier.findOrders(FindBy.TRACKING_NO, ['T1'])));
    expect(found?.history.at(-1)).toMatchObject({ status: null, statusCode: '8888' });
  });

  it('says there is no actual fee yet while SPX answers 0', async () => {
    const { spx, courier } = setUp();
    spx.replies.set('batch_get_asf', tracked({ parcel_info: { chargeable_weight: 0 }, fee_info: { actual_shipping_fee: 0 } }));
    expect(valueOf(onlyResult(await courier.actualFees(['T1'])))).toBeNull();
  });

  it.each([
    ['0', { chargeable_weight: 0 }],
    ['missing', {}],
  ])('keeps a charged fee when the weight is %s', async (_label, parcel_info) => {
    const { spx, courier } = setUp();
    spx.replies.set('batch_get_asf', tracked({ parcel_info, fee_info: { actual_shipping_fee: 8 } }));
    expect(valueOf(onlyResult(await courier.actualFees(['T1'])))).toEqual({ feeSen: 800, billedWeightG: null });
  });

  it('keeps a fee SPX did charge for a failed pickup', async () => {
    const { spx, courier } = setUp();
    const trackingNo = await book(courier, 'REF-1', {});
    spx.move(trackingNo, SpxStatusCode.PICKUP_FAILED);
    spx.replies.set('batch_get_asf', tracked({ tracking_no: trackingNo, parcel_info: { chargeable_weight: 1 }, fee_info: { actual_shipping_fee: 8 } }));
    expect(valueOf(onlyResult(await courier.actualFees([trackingNo])))).toEqual({ feeSen: 800, billedWeightG: 1_000 });
  });

  it.each([SpxStatusCode.IN_TRANSIT, SpxStatusCode.DAMAGED, SpxStatusCode.LOST, SpxStatusCode.RETURNING])(
    'calls a missing fee after pickup a SYSTEM failure, at status %s',
    async (statusCode) => {
      const { spx, courier } = setUp();
      const trackingNo = await book(courier, 'REF-1', {});
      spx.move(trackingNo, statusCode);
      spx.replies.set('batch_get_asf', reply(0, { orders: [], fail_list: [{ tracking_no: trackingNo, ret_code: 13151 }] }));
      expect(onlyResult(await courier.actualFees([trackingNo]))).toMatchObject({
        outcome: Outcome.FAILED,
        failure: { kind: CourierErrorKind.SYSTEM, rawCode: '13151' },
      });
    },
  );

  it('turns ringgit and kilograms into whole sen and grams', async () => {
    const { spx, courier } = setUp();
    spx.replies.set('batch_get_asf', tracked({ parcel_info: { chargeable_weight: 4.34 }, fee_info: { actual_shipping_fee: 8.29 } }));
    expect(valueOf(onlyResult(await courier.actualFees(['T1'])))).toEqual({ feeSen: 829, billedWeightG: 4_340 });
  });

  it.each([
    ['is not a PDF', () => new Response('<html>expired</html>')],
    ['has expired', () => new Response('gone', { status: 410 })],
  ])('fails every label when the file %s, without keeping its link', async (_label, answer) => {
    const { spx, courier } = setUp();
    const trackingNo = await book(courier, 'REF-1', {});
    spx.replies.set('label', answer);
    const labels = await courier.labels([trackingNo]);
    expect(labels).toMatchObject({ file: null, failures: [{ trackingNo, failure: { kind: CourierErrorKind.SYSTEM } }] });
    expect(JSON.stringify(labels)).not.toContain('/label');
  });
});

describe("SPX's own page of a parcel", () => {
  it.each([
    ['its address', 'https://spx.test/track?no=T1', 'https://spx.test/track?no=T1'],
    ['nothing when it is not https', 'http://spx.test/track?no=T1', null],
    ['nothing when it is a script', 'javascript:alert(1)', null],
    ['nothing when it is no address', 'T1', null],
    ['nothing when SPX leaves it out', undefined, null],
  ])('gives %s, after a booking, a question and a message', async (_label, link, trackingUrl) => {
    const { spx, courier } = setUp();
    const slot = await firstSlot(courier);
    spx.replies.set('batch_create_order', tracked({ estimated_shipping_fee: 8, tracking_link: link }));
    expect(valueOf(onlyResult(await courier.createOrders([orderFor('REF-1', slot, {})])))).toEqual({ trackingNo: 'T1', feeEstimateSen: 800, trackingUrl });
    spx.replies.set('batch_search_order', tracked({ status_code: '2001', tracking_link: link }));
    expect(valueOf(onlyResult(await courier.findOrders(FindBy.TRACKING_NO, ['T1'])))).toMatchObject({ trackingUrl });
    const push = signedPush({ order_id: 'REF-1', tracking_no: 'T1', status_code: '2001', timestamp: 100, tracking_link: link });
    expect(await courier.readStatusPush(push)).toMatchObject({ push: { trackingUrl } });
  });
});

describe('SPX webhook', () => {
  it.each([
    ['both days, in Malaysian time', { edd_min: 1_798_041_600, edd_max: 1_798_300_800 }, { from: '2026-12-24', to: '2026-12-27' }],
    ['one day as both', { edd_max: 1_798_041_600 }, { from: '2026-12-24', to: '2026-12-24' }],
    ['no day it cannot read', { edd_min: 1_798_041_600_000, edd_max: 0 }, null],
    ['no days that are the wrong way round', { edd_min: 1_798_300_800, edd_max: 1_798_041_600 }, null],
  ])('reads when SPX expects to deliver: %s', async (_label, days, expected) => {
    const push = signedPush({ order_id: 'REF-1', tracking_no: 'T1', status_code: '2001', timestamp: 100, ...days });
    expect(await setUp().courier.readStatusPush(push)).toMatchObject({ push: { expected } });
    const { spx, courier } = setUp();
    spx.replies.set('batch_search_order', tracked({ status_code: '2001', edd_info: days }));
    expect(valueOf(onlyResult(await courier.findOrders(FindBy.TRACKING_NO, ['T1'])))).toMatchObject({ expected });
  });

  it('reads a fee message, which has no status', async () => {
    const push = signedPush({ order_id: 'REF-1', tracking_no: 'T1', timestamp: 100, latest_shipping_fee: 17, latest_chargeable_weight: 4.34 });
    expect(await setUp().courier.readStatusPush(push)).toEqual({
      outcome: PushOutcome.ACCEPTED,
      push: { orderRef: 'REF-1', trackingNo: 'T1', update: null, expected: null, trackingUrl: null, actualFee: { feeSen: 1_700, billedWeightG: 4_340 } },
    });
  });

  it("keeps the fee in SPX's published fee message, which has no weight", async () => {
    const push = signedPush({ tracking_no: 'SPXVN04927934604C', order_id: 'ET20241226000OL', timestamp: 1745578552, latest_shipping_fee: 100 });
    expect(await setUp().courier.readStatusPush(push)).toEqual({
      outcome: PushOutcome.ACCEPTED,
      push: { orderRef: 'ET20241226000OL', trackingNo: 'SPXVN04927934604C', update: null, expected: null, trackingUrl: null, actualFee: { feeSen: 10_000, billedWeightG: null } },
    });
  });

  it.each([
    ['is not an object', ['x']],
    ['has no order', { tracking_no: 'T1', status_code: '2001', timestamp: 100 }],
    ['has a status without a time', { order_id: 'REF-1', tracking_no: 'T1', status_code: '2001' }],
    ['has a time that is not in seconds', { order_id: 'REF-1', tracking_no: 'T1', status_code: '2001', timestamp: 1_798_041_600_000 }],
  ])('calls a signed message that %s UNREADABLE', async (_label, body) => {
    const push = signedPush(body as Record<string, unknown>);
    expect(await setUp().courier.readStatusPush(push)).toEqual({ outcome: PushOutcome.UNREADABLE });
  });

  it.each(['app-id', 'timestamp', 'random-num'])('refuses a message whose %s was changed', async (header) => {
    const push = signedPush({ order_id: 'REF-1', tracking_no: 'T1', status_code: '2001', timestamp: 100 });
    push.headers.set(header, '1');
    expect(await setUp().courier.readStatusPush(push)).toEqual({ outcome: PushOutcome.BAD_SIGNATURE });
  });
});

describe('SPX errors', () => {
  it.each([
    [10019, CourierErrorKind.DATA],
    [13002, CourierErrorKind.DATA],
    [1007, CourierErrorKind.SYSTEM],
    [77777, CourierErrorKind.SYSTEM],
  ])('calls %i a %s failure in plain words, and keeps the raw answer', (ret_code, kind) => {
    const { failure } = refusalFrom({ ret_code, message: 'raw words', debug_msg: 'why' });
    expect(failure).toMatchObject({ kind, rawCode: String(ret_code), rawReply: { message: 'raw words', debug_msg: 'why' } });
    expect(failure.message).not.toContain('raw words');
  });

  it('never puts the SPX login into a failure', async () => {
    const { spx, courier } = setUp();
    spx.replies.set('batch_search_order', () => new Response('oops', { status: 500 }));
    const result = JSON.stringify(await courier.findOrders(FindBy.ORDER_REF, ['REF-1']));
    expect(result).not.toMatch(/test-user-secret|test-app-secret|239404781503925/);
  });
});

describe('spxAccountFrom', () => {
  const settings = { SPX_BASE_URL: 'https://spx.test', SPX_APP_ID: '100000', SPX_APP_SECRET: 'a', SPX_USER_ID: '239404781503925', SPX_USER_SECRET: 'b' };

  it('gives the account once every secret is set', () => {
    expect(spxAccountFrom(settings)).toEqual({
      account: { baseUrl: 'https://spx.test', appId: '100000', appSecret: 'a', userId: 239404781503925, userSecret: 'b' },
    });
  });

  it('names what is missing before the key arrives', () => {
    expect(spxAccountFrom({ SPX_BASE_URL: 'https://spx.test' })).toEqual({
      missing: ['SPX_APP_ID', 'SPX_APP_SECRET', 'SPX_USER_ID', 'SPX_USER_SECRET'],
    });
    expect(spxAccountFrom({ ...settings, SPX_USER_ID: 'abc' })).toEqual({ missing: ['SPX_USER_ID'] });
  });
});
