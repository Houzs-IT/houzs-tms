import { env } from 'cloudflare:workers';
import postgres from 'postgres';
import { beforeEach, describe, expect, it } from 'vitest';
import { CourierStatus, FindBy } from '../src/courier/courier';
import { FakeCourier, FakePostcode } from '../src/courier/fake/fake-courier';
import { FakeStatusCode } from '../src/courier/fake/statuses';
import { companyDatabase } from '../src/db/client';
import { PostgresFakeOrderStore } from '../src/db/fake-courier-store';
import { itBehavesLikeACourier } from '../test/courier/courier-contract';

const { TEST_OWNER_DATABASE, HYPERDRIVE } = env as unknown as { TEST_OWNER_DATABASE: string; HYPERDRIVE: { connectionString: string } };
const owner = postgres(TEST_OWNER_DATABASE, { max: 1, prepare: false, fetch_types: false });

const storeOf = (companyId: number) => new PostgresFakeOrderStore(companyDatabase(HYPERDRIVE.connectionString, companyId), companyId);
const goingTo = (postcode: string) => ({ recipient: { name: 'Test Customer', phone: '0123456789', address: '2 Jalan Contoh', postcode } });
const order = { orderRef: 'REF-1', trackingNo: 'T1', recipientPostcode: '50000', weightG: 1, billedWeightG: 1, pickupDate: '2026-12-24', history: [{ statusCode: 'A', occurredAt: new Date('2026-12-22T01:00:00Z') }] };

beforeEach(async () => {
  await owner`TRUNCATE tms.fake_courier_orders`;
});

itBehavesLikeACourier('FakeCourier on Postgres', () => {
  const courier = new FakeCourier({ store: storeOf(1), now: () => new Date('2026-12-22T01:00:00Z'), pushSecret: 'test-push-secret' });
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
    moveTo: (trackingNo, status) => move(trackingNo, status === CourierStatus.DELIVERED ? FakeStatusCode.DELIVERED : FakeStatusCode.PICKED_UP),
    failPickup: (trackingNo) => move(trackingNo, FakeStatusCode.PICKUP_FAILED),
  };
});

describe('the fake orders in Postgres', () => {
  it('gives back an order as it was added, to its own company only', async () => {
    expect(await storeOf(1).add(order)).toBe(true);
    expect(await storeOf(1).find(FindBy.ORDER_REF, 'REF-1')).toEqual(order);
    expect(await storeOf(2).find(FindBy.ORDER_REF, 'REF-1')).toBeNull();
  });

  it('adds one of two orders with the same ref made at the same time', async () => {
    const added = await Promise.all(['T1', 'T2'].map((trackingNo) => storeOf(1).add({ ...order, trackingNo })));
    expect(added.toSorted()).toEqual([false, true]);
  });
});
