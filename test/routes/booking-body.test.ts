import { describe, expect, it } from 'vitest';
import spec from '../../contracts/tms.openapi.json';
import { CourierCode } from '../../src/courier/courier';
import { readBooking, readNewParcels } from '../../src/routes/booking-body';

const DRAFTS = spec.paths['/parcels'].post.requestBody.content['application/json'].example;
const BOOKING = spec.paths['/parcels/book'].post.requestBody.content['application/json'].example;
const [PARCEL] = DRAFTS.parcels;
const [BOOKED] = BOOKING.parcels;
const ACTIVE = [CourierCode.SPX] as [CourierCode.SPX];

const withDetails = (changes: Record<string, unknown>) => ({ ...DRAFTS, parcels: [{ ...PARCEL, details: { ...PARCEL?.details, ...changes } }] });

describe('the body that makes drafts', () => {
  it('reads the contract example', () => {
    expect(readNewParcels(DRAFTS, ACTIVE)).toEqual(DRAFTS);
  });

  it.each<[string, unknown, string]>([
    ['no body', null, 'Pick a courier.'],
    ['a courier that is not switched on', { ...DRAFTS, courier: 'FAKE' }, 'Pick a courier.'],
    ['no parcels', { ...DRAFTS, parcels: [] }, 'Send 1 to 100 parcels at a time.'],
    ['101 parcels', { ...DRAFTS, parcels: Array.from({ length: 101 }, () => PARCEL) }, 'Send 1 to 100 parcels at a time.'],
    ['a parcel without items', { ...DRAFTS, parcels: [PARCEL, { ...PARCEL, lines: [] }] }, 'Parcel 2: Pick at least one item, each with a whole quantity above 0.'],
    ['part of a gram', withDetails({ weightG: 1500.5 }), 'Parcel 1: Weight must be whole grams above 0.'],
    ['part of a sen', withDetails({ declaredValueSen: 0.5 }), 'Parcel 1: Declared value must be whole sen, 0 or more.'],
    ['a size left out', withDetails({ heightMm: undefined }), 'Parcel 1: Length, width and height must be whole mm above 0, or null when not measured.'],
    ['a value too big for the database', withDetails({ declaredValueSen: 2_147_483_648 }), 'Parcel 1: Declared value must be whole sen, 0 or more.'],
  ])('refuses %s', (_label, body, problem) => {
    expect(readNewParcels(body, ACTIVE)).toEqual({ problems: [problem] });
  });
});

describe('the body that books', () => {
  it('reads the contract example', () => {
    const pickupSlot = { start: new Date(BOOKING.pickupSlot.start), end: new Date(BOOKING.pickupSlot.end) };
    expect(readBooking(BOOKING, ACTIVE)).toEqual({ newOrder: { courier: BOOKING.courier, pickupSlot }, parcels: BOOKING.parcels });
  });

  it('needs no courier and no slot to finish an order the courier already has', () => {
    expect(readBooking({ ...BOOKING, courier: null, pickupSlot: null }, ACTIVE)).toEqual({ newOrder: null, parcels: BOOKING.parcels });
  });

  it.each<[string, unknown, string]>([
    ['a courier without a slot', { ...BOOKING, pickupSlot: null }, 'Pick a pickup slot.'],
    ['a slot without a courier', { ...BOOKING, courier: null }, 'Pick a courier.'],
    ['a slot that is no time', { ...BOOKING, pickupSlot: { start: 'soon', end: 'later' } }, 'Pick a pickup slot.'],
    ['a slot that ends before it starts', { ...BOOKING, pickupSlot: { start: BOOKING.pickupSlot.end, end: BOOKING.pickupSlot.start } }, 'Pick a pickup slot.'],
    ['the same DO twice', { ...BOOKING, parcels: [BOOKED, BOOKED] }, 'Parcel 2: This delivery order is in the list twice.'],
    ['an id that is no id', { ...BOOKING, parcels: [{ doId: 'DO-1', details: null }] }, 'Parcel 1: The delivery order id is not valid.'],
  ])('refuses %s', (_label, body, problem) => {
    expect(readBooking(body, ACTIVE)).toEqual({ problems: [problem] });
  });
});
