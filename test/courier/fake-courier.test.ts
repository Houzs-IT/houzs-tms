import { describe, expect, it } from 'vitest';
import { CourierStatus, FindBy, Outcome, PushOutcome } from '../../src/courier/courier';
import { FakeCourier, FakePostcode } from '../../src/courier/fake/fake-courier';
import { signedFakePush } from '../../src/courier/fake/push';
import { FakeStatusCode } from '../../src/courier/fake/statuses';
import { book, firstSlot, itBehavesLikeACourier, onlyResult, orderFor, valueOf } from './courier-contract';
import { MemoryOrderStore } from './memory-store';

const PUSH_SECRET = 'test-push-secret';
const NINE_AM_IN_MALAYSIA = '2026-12-22T01:00:00Z';

const fakeCourierAt = (time: string) => new FakeCourier({ store: new MemoryOrderStore(), now: () => new Date(time), pushSecret: PUSH_SECRET });

const goingTo = (postcode: string) => ({ recipient: { name: 'Test Customer', phone: '0123456789', address: '2 Jalan Contoh', postcode } });

const CODE_FOR: Partial<Record<CourierStatus, FakeStatusCode>> = {
  [CourierStatus.IN_TRANSIT]: FakeStatusCode.PICKED_UP,
  [CourierStatus.DELIVERED]: FakeStatusCode.DELIVERED,
};

itBehavesLikeACourier('FakeCourier', () => {
  const courier = fakeCourierAt(NINE_AM_IN_MALAYSIA);
  return {
    courier,
    notCovered: goingTo(FakePostcode.NOT_COVERED),
    courierDown: goingTo(FakePostcode.COURIER_DOWN),
    replyLost: goingTo(FakePostcode.REPLY_LOST),
    moveTo: async (trackingNo, status) => {
      const push = await courier.moveParcel(trackingNo, CODE_FOR[status] ?? '');
      if (push === null) throw new Error('parcel not found');
      return push;
    },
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
