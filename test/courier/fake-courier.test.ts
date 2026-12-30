import { describe, expect, it } from 'vitest';
import { CourierErrorKind, CourierStatus, FindBy, Outcome, PushOutcome, isAnswer } from '../../src/courier/courier';
import { FakeCourier, FakePostcode } from '../../src/courier/fake/fake-courier';
import { signedFakePush } from '../../src/courier/fake/push';
import { FakeStatusCode } from '../../src/courier/fake/statuses';
import type { FakeOrder } from '../../src/courier/fake/store';
import { book, firstSlot, itBehavesLikeACourier, onlyResult, orderFor, valueOf } from './courier-contract';
import { MemoryOrderStore } from './memory-store';

const PUSH_SECRET = 'test-push-secret';
const NINE_AM_IN_MALAYSIA = '2026-12-22T01:00:00Z';

const fakeCourierWith = (store: MemoryOrderStore, now: () => Date) => new FakeCourier({ store, now, pushSecret: PUSH_SECRET });

const fakeCourierAt = (time: string) => fakeCourierWith(new MemoryOrderStore(), () => new Date(time));

const nineAm = () => new Date(NINE_AM_IN_MALAYSIA);

class BrokenForSomeStore extends MemoryOrderStore {
  readonly broken = new Set<string>();

  override add(order: FakeOrder): Promise<boolean> {
    return this.broken.has(order.orderRef) ? Promise.reject(new Error('connection reset')) : super.add(order);
  }

  override find(by: FindBy, id: string): Promise<FakeOrder | null> {
    return this.broken.has(id) ? Promise.reject(new Error('connection reset')) : super.find(by, id);
  }
}

class PickedUpAfterNextReadStore extends MemoryOrderStore {
  pickUpAfterNextRead = false;

  override async find(by: FindBy, id: string): Promise<FakeOrder | null> {
    const order = await super.find(by, id);
    if (this.pickUpAfterNextRead) {
      this.pickUpAfterNextRead = false;
      await this.addStatus(id, { statusCode: FakeStatusCode.PICKED_UP, occurredAt: nineAm() });
    }
    return order;
  }
}

const goingTo = (postcode: string) => ({ recipient: { name: 'Test Customer', phone: '0123456789', address: '2 Jalan Contoh', postcode } });

const CODE_FOR: Partial<Record<CourierStatus, FakeStatusCode>> = {
  [CourierStatus.IN_TRANSIT]: FakeStatusCode.PICKED_UP,
  [CourierStatus.DELIVERED]: FakeStatusCode.DELIVERED,
};

itBehavesLikeACourier('FakeCourier', () => {
  const courier = fakeCourierAt(NINE_AM_IN_MALAYSIA);
  const move = async (trackingNo: string, statusCode: string) => {
    const push = await courier.moveParcel(trackingNo, statusCode);
    if (push === null) throw new Error('parcel not found');
    return push;
  };
  return {
    courier,
    notCovered: goingTo(FakePostcode.NOT_COVERED),
    courierDown: goingTo(FakePostcode.COURIER_DOWN),
    replyLost: goingTo(FakePostcode.REPLY_LOST),
    moveTo: (trackingNo, status) => move(trackingNo, CODE_FOR[status] ?? ''),
    failPickup: (trackingNo) => move(trackingNo, FakeStatusCode.PICKUP_FAILED),
  };
});

describe('FakeCourier', () => {
  it.each([
    ['before 10 am, today', NINE_AM_IN_MALAYSIA, '2026-12-22T02:00:00.000Z'],
    ['after 10 am, tomorrow', '2026-12-22T03:00:00Z', '2026-12-23T02:00:00.000Z'],
    ['just after midnight in Malaysia, that day', '2026-12-22T16:30:00Z', '2026-12-23T02:00:00.000Z'],
  ])('offers its first slot %s', async (_label, now, start) => {
    const slots = valueOf(await fakeCourierAt(now).pickupSlots());
    expect(slots).toHaveLength(5);
    expect(slots[0]?.start.toISOString()).toBe(start);
  });

  it.each([
    [1_000, 800],
    [1_001, 950],
    [30_000, 5_150],
  ])('estimates %i g at %i sen', async (weightG, feeSen) => {
    const courier = fakeCourierAt(NINE_AM_IN_MALAYSIA);
    const estimate = onlyResult(await courier.estimateFees([orderFor('REF-1', await firstSlot(courier), { weightG })]));
    expect(valueOf(estimate)).toBe(feeSen);
  });

  it('charges a big light parcel by its size, so the actual fee is higher than the estimate', async () => {
    const courier = fakeCourierAt(NINE_AM_IN_MALAYSIA);
    const trackingNo = await book(courier, 'REF-1', { weightG: 1_000, lengthMm: 500, widthMm: 500, heightMm: 200 });
    await courier.moveParcel(trackingNo, FakeStatusCode.PICKED_UP);
    expect(valueOf(onlyResult(await courier.actualFees([trackingNo])))).toEqual({ feeSen: 2_150, billedWeightG: 10_000 });
  });

  it('sends the actual fee with the pickup push', async () => {
    const courier = fakeCourierAt(NINE_AM_IN_MALAYSIA);
    const push = await courier.moveParcel(await book(courier, 'REF-1', {}), FakeStatusCode.PICKED_UP);
    const reading = push === null ? null : await courier.readStatusPush(push);
    expect(reading).toMatchObject({ push: { actualFee: { feeSen: 950, billedWeightG: 1_500 } } });
  });

  it('keeps a fee that a push sends without a weight', async () => {
    const body = { orderRef: 'REF-1', trackingNo: 'FAKE1', statusCode: 'PICKED_UP', occurredAt: NINE_AM_IN_MALAYSIA, feeSen: 800, billedWeightG: null, expected: null };
    const reading = await fakeCourierAt(NINE_AM_IN_MALAYSIA).readStatusPush(await signedFakePush(JSON.stringify(body), PUSH_SECRET));
    expect(reading).toMatchObject({ push: { actualFee: { feeSen: 800, billedWeightG: null } } });
  });

  it('cancels but loses the reply, then says OK when asked to cancel again', async () => {
    const courier = fakeCourierAt(NINE_AM_IN_MALAYSIA);
    await courier.createOrders([orderFor('REF-1', await firstSlot(courier), goingTo(FakePostcode.REPLY_LOST))]);
    const trackingNo = valueOf(onlyResult(await courier.findOrders(FindBy.ORDER_REF, ['REF-1'])))?.trackingNo ?? '';
    expect(onlyResult(await courier.cancelOrders([trackingNo])).outcome).toBe(Outcome.NOT_SURE);
    expect(onlyResult(await courier.cancelOrders([trackingNo])).outcome).toBe(Outcome.OK);
  });

  it('passes on a status code nobody knows, with no status of ours (D5)', async () => {
    const courier = fakeCourierAt(NINE_AM_IN_MALAYSIA);
    const push = await courier.moveParcel(await book(courier, 'REF-1', {}), 'SOMETHING_NEW');
    const reading = push === null ? null : await courier.readStatusPush(push);
    expect(reading).toMatchObject({ outcome: PushOutcome.ACCEPTED, push: { update: { status: null, statusCode: 'SOMETHING_NEW' } } });
  });

  it('finds a parcel whose newest status code nobody knows, and passes the raw code on (D5)', async () => {
    const courier = fakeCourierAt(NINE_AM_IN_MALAYSIA);
    const trackingNo = await book(courier, 'REF-1', {});
    await courier.moveParcel(trackingNo, 'SOMETHING_NEW');
    const found = valueOf(onlyResult(await courier.findOrders(FindBy.TRACKING_NO, [trackingNo])));
    expect(found?.history.at(-1)).toMatchObject({ status: null, statusCode: 'SOMETHING_NEW' });
  });

  it('charges nothing and can still cancel when an unknown code arrives before pickup (D5)', async () => {
    const courier = fakeCourierAt(NINE_AM_IN_MALAYSIA);
    const trackingNo = await book(courier, 'REF-1', {});
    const push = await courier.moveParcel(trackingNo, 'SOMETHING_NEW');
    expect(push === null ? null : await courier.readStatusPush(push)).toMatchObject({ push: { actualFee: null } });
    expect(valueOf(onlyResult(await courier.actualFees([trackingNo])))).toBeNull();
    expect(onlyResult(await courier.cancelOrders([trackingNo])).outcome).toBe(Outcome.OK);
  });

  it('keeps a cancelled parcel cancelled when an unknown code arrives (D5)', async () => {
    const courier = fakeCourierAt(NINE_AM_IN_MALAYSIA);
    const trackingNo = await book(courier, 'REF-1', {});
    await courier.cancelOrders([trackingNo]);
    await courier.moveParcel(trackingNo, 'SOMETHING_NEW');
    expect((await courier.labels([trackingNo])).file).toBeNull();
  });

  it('is not sure when a booked parcel is sent again after its pickup slot has passed', async () => {
    let now = NINE_AM_IN_MALAYSIA;
    const courier = fakeCourierWith(new MemoryOrderStore(), () => new Date(now));
    const order = orderFor('REF-1', await firstSlot(courier), goingTo(FakePostcode.REPLY_LOST));
    expect(onlyResult(await courier.createOrders([order])).outcome).toBe(Outcome.NOT_SURE);
    now = '2026-12-22T03:00:00Z';
    expect(onlyResult(await courier.createOrders([order])).outcome).toBe(Outcome.NOT_SURE);
  });

  it.each([FakePostcode.NOT_COVERED, FakePostcode.COURIER_DOWN])('is not sure about a used order ref sent again to postcode %s', async (postcode) => {
    const courier = fakeCourierAt(NINE_AM_IN_MALAYSIA);
    await book(courier, 'REF-1', {});
    const again = onlyResult(await courier.createOrders([orderFor('REF-1', await firstSlot(courier), goingTo(postcode))]));
    expect(again.outcome).toBe(Outcome.NOT_SURE);
  });

  it('books once when the same order ref is in the batch twice', async () => {
    const courier = fakeCourierAt(NINE_AM_IN_MALAYSIA);
    const order = orderFor('REF-1', await firstSlot(courier), {});
    const results = await courier.createOrders([order, order]);
    expect(results.map(({ result }) => result.outcome)).toEqual([Outcome.OK, Outcome.NOT_SURE]);
  });

  it('fails a cancel when the parcel is picked up between reading and writing', async () => {
    const store = new PickedUpAfterNextReadStore();
    const courier = fakeCourierWith(store, nineAm);
    const trackingNo = await book(courier, 'REF-1', {});
    store.pickUpAfterNextRead = true;
    expect(onlyResult(await courier.cancelOrders([trackingNo]))).toMatchObject({ outcome: Outcome.FAILED, failure: { rawCode: 'TOO_LATE' } });
    const stored = await store.find(FindBy.TRACKING_NO, trackingNo);
    expect(stored?.history.map(({ statusCode }) => statusCode)).toEqual([FakeStatusCode.PENDING_PICKUP, FakeStatusCode.PICKED_UP]);
  });

  it('lets a tester move a parcel that is already cancelled', async () => {
    const courier = fakeCourierAt(NINE_AM_IN_MALAYSIA);
    const trackingNo = await book(courier, 'REF-1', {});
    await courier.cancelOrders([trackingNo]);
    await courier.moveParcel(trackingNo, FakeStatusCode.PICKED_UP);
    const found = valueOf(onlyResult(await courier.findOrders(FindBy.TRACKING_NO, [trackingNo])));
    expect(found?.history.at(-1)?.status).toBe(CourierStatus.IN_TRANSIT);
  });

  describe('when its store fails for one parcel', () => {
    const storeFailure = { kind: CourierErrorKind.SYSTEM, rawReply: 'connection reset' };

    async function threeParcelsWithTheSecondBroken() {
      const store = new BrokenForSomeStore();
      const courier = fakeCourierWith(store, nineAm);
      const first = await book(courier, 'REF-1', {});
      const second = await book(courier, 'REF-2', {});
      const third = await book(courier, 'REF-3', {});
      store.broken.add(second);
      return { courier, second, trackingNos: [first, second, third] };
    }

    it('still returns the tracking numbers of the others when booking', async () => {
      const store = new BrokenForSomeStore();
      store.broken.add('REF-2');
      const courier = fakeCourierWith(store, nineAm);
      const slot = await firstSlot(courier);
      const results = await courier.createOrders(['REF-1', 'REF-2', 'REF-3'].map((ref) => orderFor(ref, slot, {})));
      expect(results.map(({ result }) => result.outcome)).toEqual([Outcome.OK, Outcome.NOT_SURE, Outcome.OK]);
      expect(results[1]?.result).toMatchObject({ failure: storeFailure });
    });

    it('is not sure about that cancel only', async () => {
      const { courier, trackingNos } = await threeParcelsWithTheSecondBroken();
      const results = await courier.cancelOrders(trackingNos);
      expect(results.map(({ result }) => result.outcome)).toEqual([Outcome.OK, Outcome.NOT_SURE, Outcome.OK]);
      expect(results[1]?.result).toMatchObject({ failure: storeFailure });
    });

    it('fails that parcel only when finding and when asking for fees', async () => {
      const { courier, trackingNos } = await threeParcelsWithTheSecondBroken();
      const found = await courier.findOrders(FindBy.TRACKING_NO, trackingNos);
      const fees = await courier.actualFees(trackingNos);
      for (const results of [found, fees]) {
        expect(results.map(({ result }) => result.outcome)).toEqual([Outcome.OK, Outcome.FAILED, Outcome.OK]);
        expect(results[1]?.result).toMatchObject({ failure: storeFailure });
      }
    });

    it('still prints the other labels', async () => {
      const { courier, second, trackingNos } = await threeParcelsWithTheSecondBroken();
      const { file, failures } = await courier.labels(trackingNos);
      expect(new TextDecoder().decode(file?.bytes)).toContain('/Count 2');
      expect(failures).toEqual([{ trackingNo: second, failure: expect.objectContaining(storeFailure) as unknown }]);
    });

    it('says it in plain words, without the technical error', async () => {
      const { courier, second } = await threeParcelsWithTheSecondBroken();
      const result = onlyResult(await courier.findOrders(FindBy.TRACKING_NO, [second]));
      expect(result).toMatchObject({ failure: { message: 'The courier cannot be reached.' } });
    });
  });

  it('cannot move a parcel it does not have', async () => {
    expect(await fakeCourierAt(NINE_AM_IN_MALAYSIA).moveParcel('FAKE000000000000', FakeStatusCode.PICKED_UP)).toBeNull();
  });

  it.each(['not json', '{}', '{"orderRef":"REF-1","trackingNo":"FAKE1","statusCode":"LOST","occurredAt":"never","feeSen":null,"billedWeightG":null}'])(
    'calls a signed push it cannot read UNREADABLE: %s',
    async (body) => {
      const reading = await fakeCourierAt(NINE_AM_IN_MALAYSIA).readStatusPush(await signedFakePush(body, PUSH_SECRET));
      expect(reading).toEqual({ outcome: PushOutcome.UNREADABLE });
    },
  );
});

describe('the fake courier that a tester switched off (D24)', () => {
  it('gives no answer to any question, and takes no order and no cancel', async () => {
    const store = new MemoryOrderStore();
    const courier = fakeCourierWith(store, nineAm);
    const slot = await firstSlot(courier);
    const trackingNo = await book(courier, 'KEPT', {});
    store.isSwitchedOff = true;
    const refused = orderFor('REFUSED', slot, {});
    const answers = [
      await courier.pickupSlots(),
      onlyResult(await courier.createOrders([refused])),
      onlyResult(await courier.cancelOrders([trackingNo])),
      onlyResult(await courier.findOrders(FindBy.TRACKING_NO, [trackingNo])),
      onlyResult(await courier.actualFees([trackingNo])),
      onlyResult(await courier.estimateFees([refused])),
    ];
    for (const answer of answers) {
      expect(answer).toMatchObject({ outcome: Outcome.FAILED, failure: { kind: CourierErrorKind.SYSTEM } });
      if (answer.outcome !== Outcome.NOT_SURE) expect(isAnswer(answer)).toBe(false);
    }
    expect(await courier.labels([trackingNo])).toMatchObject({ file: null, failures: [{ trackingNo, failure: { kind: CourierErrorKind.SYSTEM } }] });
    store.isSwitchedOff = false;
    expect(valueOf(onlyResult(await courier.findOrders(FindBy.ORDER_REF, ['REFUSED'])))).toBeNull();
    expect(valueOf(onlyResult(await courier.findOrders(FindBy.ORDER_REF, ['KEPT'])))?.history).toHaveLength(1);
  });
});
