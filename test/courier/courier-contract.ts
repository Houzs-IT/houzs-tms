import { describe, expect, it } from 'vitest';
import {
  CourierErrorKind,
  CourierStatus,
  FindBy,
  Outcome,
  PushOutcome,
  type Courier,
  type CourierOrder,
  type PickupSlot,
  type PushRequest,
} from '../../src/courier/courier';

const WAREHOUSE = { name: 'Test Warehouse', phone: '03-1234 5678', address: '1 Jalan Ujian', postcode: '40000' };

export function orderFor(orderRef: string, pickupSlot: PickupSlot, changes: Partial<CourierOrder>): CourierOrder {
  return {
    orderRef,
    sender: WAREHOUSE,
    recipient: { name: 'Test Customer', phone: '+60 12-345 6789', address: '2 Jalan Contoh', postcode: '50000' },
    returnTo: WAREHOUSE,
    weightG: 1_500,
    lengthMm: null,
    widthMm: null,
    heightMm: null,
    declaredValueSen: 5_900,
    items: [{ name: 'Pillow', quantity: 2 }],
    pickupSlot,
    ...changes,
  };
}

export function onlyResult<R>(results: { id: string; result: R }[]): R {
  expect(results).toHaveLength(1);
  const [first] = results;
  if (first === undefined) throw new Error('no result');
  return first.result;
}

export function valueOf<T>(result: { outcome: Outcome.OK; value: T } | { outcome: Outcome.FAILED | Outcome.NOT_SURE }): T {
  if (result.outcome !== Outcome.OK) throw new Error(`expected ok, got ${JSON.stringify(result)}`);
  return result.value;
}

export async function firstSlot(courier: Courier): Promise<PickupSlot> {
  const [slot] = valueOf(await courier.pickupSlots());
  if (slot === undefined) throw new Error('no pickup slot');
  return slot;
}

export async function book(courier: Courier, orderRef: string, changes: Partial<CourierOrder>): Promise<string> {
  const booked = onlyResult(await courier.createOrders([orderFor(orderRef, await firstSlot(courier), changes)]));
  return valueOf(booked).trackingNo;
}

export interface CourierUnderTest {
  courier: Courier;
  notCovered: Partial<CourierOrder>;
  courierDown: Partial<CourierOrder>;
  replyLost: Partial<CourierOrder>;
  moveTo: (trackingNo: string, status: CourierStatus) => Promise<PushRequest>;
  failPickup: (trackingNo: string) => Promise<PushRequest>;
}

export function itBehavesLikeACourier(name: string, setUp: () => CourierUnderTest): void {
  describe(`${name} follows the courier contract (D24)`, () => {
    it('offers pickup slots, earliest first', async () => {
      const slots = valueOf(await setUp().courier.pickupSlots());
      expect(slots.length).toBeGreaterThan(0);
      expect(slots).toEqual(slots.toSorted((a, b) => a.start.getTime() - b.start.getTime()));
      expect(slots.every((slot) => slot.start < slot.end)).toBe(true);
    });

    it('estimates a fee in whole sen without booking anything', async () => {
      const { courier } = setUp();
      const estimate = valueOf(onlyResult(await courier.estimateFees([orderFor('REF-1', await firstSlot(courier), {})])));
      expect(Number.isInteger(estimate) && estimate > 0).toBe(true);
      expect(onlyResult(await courier.findOrders(FindBy.ORDER_REF, ['REF-1']))).toEqual({ outcome: Outcome.OK, value: null });
    });

    it('estimates a fee without names, phones and items, and says what is wrong with a parcel', async () => {
      const { courier } = setUp();
      const parcel = { orderRef: '0', sender: { address: '1 Jalan Ujian', postcode: '40000' }, recipient: { address: '2 Jalan Contoh', postcode: '50000' }, weightG: 1_500, lengthMm: null, widthMm: null, heightMm: null, declaredValueSen: 5_900 };
      const results = await courier.estimateFees([parcel, { ...parcel, orderRef: '1', weightG: 30_001, recipient: { address: '', postcode: '1' } }]);
      expect(results).toMatchObject([
        { id: '0', result: { outcome: Outcome.OK } },
        { id: '1', result: { outcome: Outcome.FAILED, failure: { kind: CourierErrorKind.DATA, message: 'Customer address is missing. Customer postcode must be 5 digits. Weight is over 30 kg. Split the parcel.' } } },
      ]);
    });

    it('books a parcel that can then be found by order ref and by tracking number', async () => {
      const { courier } = setUp();
      const trackingNo = await book(courier, 'REF-1', {});
      const byRef = valueOf(onlyResult(await courier.findOrders(FindBy.ORDER_REF, ['REF-1'])));
      const byTrackingNo = valueOf(onlyResult(await courier.findOrders(FindBy.TRACKING_NO, [trackingNo])));
      expect(byRef).toMatchObject({ orderRef: 'REF-1', trackingNo });
      expect(byRef?.history.at(-1)?.status).toBe(CourierStatus.BOOKED);
      expect(byTrackingNo).toEqual(byRef);
    });

    it('answers for every parcel in the order given, and one bad parcel does not stop the others', async () => {
      const { courier, notCovered } = setUp();
      const slot = await firstSlot(courier);
      const results = await courier.createOrders([orderFor('REF-1', slot, {}), orderFor('REF-2', slot, notCovered), orderFor('REF-3', slot, {})]);
      expect(results.map(({ id, result }) => [id, result.outcome])).toEqual([
        ['REF-1', Outcome.OK],
        ['REF-2', Outcome.FAILED],
        ['REF-3', Outcome.OK],
      ]);
    });

    it('calls a parcel Purchasing can fix a DATA failure, and books nothing', async () => {
      const { courier, notCovered } = setUp();
      const slot = await firstSlot(courier);
      const tooHeavy = { weightG: courier.limits.maxWeightG + 1 };
      const results = await courier.createOrders([orderFor('REF-1', slot, notCovered), orderFor('REF-2', slot, tooHeavy)]);
      for (const { id, result } of results) {
        expect(result).toMatchObject({ outcome: Outcome.FAILED, failure: { kind: CourierErrorKind.DATA } });
        expect(onlyResult(await courier.findOrders(FindBy.ORDER_REF, [id]))).toEqual({ outcome: Outcome.OK, value: null });
      }
    });

    it('calls a courier that cannot be reached a SYSTEM failure', async () => {
      const { courier, courierDown } = setUp();
      const result = onlyResult(await courier.createOrders([orderFor('REF-1', await firstSlot(courier), courierDown)]));
      expect(result).toMatchObject({ outcome: Outcome.FAILED, failure: { kind: CourierErrorKind.SYSTEM } });
    });

    it('is not sure when the reply is lost, and the parcel can then be found by its order ref', async () => {
      const { courier, replyLost } = setUp();
      const result = onlyResult(await courier.createOrders([orderFor('REF-1', await firstSlot(courier), replyLost)]));
      expect(result.outcome).toBe(Outcome.NOT_SURE);
      expect(valueOf(onlyResult(await courier.findOrders(FindBy.ORDER_REF, ['REF-1'])))?.trackingNo).toEqual(expect.any(String));
    });

    it('never books the same order ref twice', async () => {
      const { courier } = setUp();
      const trackingNo = await book(courier, 'REF-1', {});
      const again = onlyResult(await courier.createOrders([orderFor('REF-1', await firstSlot(courier), {})]));
      expect(again.outcome).toBe(Outcome.NOT_SURE);
      expect(valueOf(onlyResult(await courier.findOrders(FindBy.ORDER_REF, ['REF-1'])))?.trackingNo).toBe(trackingNo);
    });

    it('is not sure about a used order ref, even when the pickup slot is not offered', async () => {
      const { courier } = setUp();
      const trackingNo = await book(courier, 'REF-1', {});
      const past = { start: new Date('2020-01-01T02:00:00Z'), end: new Date('2020-01-01T11:00:00Z') };
      expect(onlyResult(await courier.createOrders([orderFor('REF-1', past, {})])).outcome).toBe(Outcome.NOT_SURE);
      expect(valueOf(onlyResult(await courier.findOrders(FindBy.ORDER_REF, ['REF-1'])))?.trackingNo).toBe(trackingNo);
    });

    it('refuses a pickup slot that is not offered', async () => {
      const { courier } = setUp();
      const past = { start: new Date('2020-01-01T02:00:00Z'), end: new Date('2020-01-01T11:00:00Z') };
      const result = onlyResult(await courier.createOrders([orderFor('REF-1', past, {})]));
      expect(result).toMatchObject({ outcome: Outcome.FAILED, failure: { kind: CourierErrorKind.DATA } });
    });

    it('cancels a parcel waiting for pickup, and says OK again if it is already cancelled', async () => {
      const { courier } = setUp();
      const trackingNo = await book(courier, 'REF-1', {});
      expect(onlyResult(await courier.cancelOrders([trackingNo])).outcome).toBe(Outcome.OK);
      expect(onlyResult(await courier.cancelOrders([trackingNo])).outcome).toBe(Outcome.OK);
      const found = valueOf(onlyResult(await courier.findOrders(FindBy.TRACKING_NO, [trackingNo])));
      expect(found?.history.at(-1)?.status).toBe(CourierStatus.CANCELLED);
    });

    it('cancels once when the same parcel is in the batch twice', async () => {
      const { courier } = setUp();
      const trackingNo = await book(courier, 'REF-1', {});
      const results = await courier.cancelOrders([trackingNo, trackingNo]);
      expect(results.map(({ result }) => result.outcome)).toEqual([Outcome.OK, Outcome.OK]);
      const found = valueOf(onlyResult(await courier.findOrders(FindBy.TRACKING_NO, [trackingNo])));
      expect(found?.history.filter(({ status }) => status === CourierStatus.CANCELLED)).toHaveLength(1);
    });

    it('refuses to cancel after pickup', async () => {
      const { courier, moveTo } = setUp();
      const trackingNo = await book(courier, 'REF-1', {});
      await moveTo(trackingNo, CourierStatus.IN_TRANSIT);
      const result = onlyResult(await courier.cancelOrders([trackingNo]));
      expect(result).toMatchObject({ outcome: Outcome.FAILED, failure: { kind: CourierErrorKind.DATA } });
    });

    it('returns one label file for the good parcels and lists the others', async () => {
      const { courier } = setUp();
      const good = await book(courier, 'REF-1', {});
      const cancelled = await book(courier, 'REF-2', {});
      await courier.cancelOrders([cancelled]);
      const { file, failures } = await courier.labels([good, cancelled]);
      expect(file?.contentType).toBe('application/pdf');
      expect(new TextDecoder().decode(file?.bytes.slice(0, 5))).toBe('%PDF-');
      expect(failures.map(({ trackingNo }) => trackingNo)).toEqual([cancelled]);
      expect((await courier.labels([cancelled])).file).toBeNull();
    });

    it('knows the actual fee only after pickup', async () => {
      const { courier, moveTo } = setUp();
      const trackingNo = await book(courier, 'REF-1', {});
      expect(valueOf(onlyResult(await courier.actualFees([trackingNo])))).toBeNull();
      await moveTo(trackingNo, CourierStatus.IN_TRANSIT);
      const fee = valueOf(onlyResult(await courier.actualFees([trackingNo])));
      expect(fee?.feeSen).toBeGreaterThan(0);
      expect(fee?.billedWeightG).toBeGreaterThan(0);
    });

    it('has no actual fee for a parcel whose pickup failed', async () => {
      const { courier, failPickup } = setUp();
      const trackingNo = await book(courier, 'REF-1', {});
      const reading = await courier.readStatusPush(await failPickup(trackingNo));
      expect(reading).toMatchObject({ outcome: PushOutcome.ACCEPTED, push: { update: { status: CourierStatus.PROBLEM }, actualFee: null } });
      expect(onlyResult(await courier.actualFees([trackingNo]))).toEqual({ outcome: Outcome.OK, value: null });
    });

    it('reads a signed push, and shows the same status when asked', async () => {
      const { courier, moveTo } = setUp();
      const trackingNo = await book(courier, 'REF-1', {});
      const reading = await courier.readStatusPush(await moveTo(trackingNo, CourierStatus.DELIVERED));
      expect(reading).toMatchObject({
        outcome: PushOutcome.ACCEPTED,
        push: { orderRef: 'REF-1', trackingNo, update: { status: CourierStatus.DELIVERED } },
      });
      const found = valueOf(onlyResult(await courier.findOrders(FindBy.TRACKING_NO, [trackingNo])));
      const pushed = reading.outcome === PushOutcome.ACCEPTED ? reading.push.update : null;
      expect(found?.history.at(-1)).toMatchObject({ statusCode: pushed?.statusCode, occurredAt: pushed?.occurredAt });
    });

    it('refuses a push whose body was changed or whose signature is missing', async () => {
      const { courier, moveTo } = setUp();
      const push = await moveTo(await book(courier, 'REF-1', {}), CourierStatus.IN_TRANSIT);
      const changed = { ...push, body: push.body.replace('REF-1', 'REF-9') };
      expect(changed.body).not.toBe(push.body);
      expect(await courier.readStatusPush(changed)).toEqual({ outcome: PushOutcome.BAD_SIGNATURE });
      expect(await courier.readStatusPush({ headers: new Headers(), body: push.body })).toEqual({ outcome: PushOutcome.BAD_SIGNATURE });
    });

    it('has a code for every status a courier can report, and none for PACKED, which is ours', () => {
      const reported = new Set(Array.from(setUp().courier.statuses.values(), ({ status }) => status));
      expect(reported).toEqual(new Set(Object.values(CourierStatus).filter((status) => status !== CourierStatus.PACKED)));
    });
  });
}
