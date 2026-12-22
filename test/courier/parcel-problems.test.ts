import { describe, expect, it } from 'vitest';
import type { CourierOrder } from '../../src/courier/courier';
import { FAKE_LIMITS } from '../../src/courier/fake/fake-courier';
import { parcelProblems, phoneDigits } from '../../src/courier/parcel-problems';
import { orderFor } from './courier-contract';

const SLOT = { start: new Date('2026-12-22T02:00:00Z'), end: new Date('2026-12-22T11:00:00Z') };
const problemsWith = (changes: Partial<CourierOrder>) => parcelProblems(orderFor('REF-1', SLOT, changes), FAKE_LIMITS);
const customer = (changes: Partial<CourierOrder['recipient']>) => ({
  recipient: { name: 'Test Customer', phone: '0123456789', address: '2 Jalan Contoh', postcode: '50000', ...changes },
});

describe('parcelProblems', () => {
  it.each<[string, Partial<CourierOrder>]>([
    ['a normal parcel', {}],
    ['just over the lowest weight', { weightG: 101 }],
    ['the highest weight', { weightG: 30_000 }],
    ['the longest side', { lengthMm: 1_250, widthMm: 1_250, heightMm: 1_250 }],
    ['a declared value of 0', { declaredValueSen: 0 }],
    ['the longest order ref', { orderRef: 'R'.repeat(31) }],
    ['a landline', customer({ phone: '03-8888 1234' })],
  ])('accepts %s', (_label, changes) => {
    expect(problemsWith(changes)).toEqual([]);
  });

  it.each<[string, Partial<CourierOrder>, string]>([
    ['exactly the lowest weight', { weightG: 100 }, 'Weight must be over 0.1 kg.'],
    ['a missing weight', { weightG: Number.NaN }, 'Weight must be over 0.1 kg.'],
    ['too much weight', { weightG: 30_001 }, 'Weight is over 30 kg. Split the parcel.'],
    ['a side that is too long', { widthMm: 1_251 }, 'One side is over 125 cm. Split the parcel.'],
    ['a side of 0', { heightMm: 0 }, 'Length, width and height must be more than 0.'],
    ['a negative declared value', { declaredValueSen: -1 }, 'Declared value cannot be negative.'],
    ['no items', { items: [] }, 'The parcel has no items.'],
    ['an order ref that is too long', { orderRef: 'R'.repeat(32) }, 'Order reference must be 1 to 31 characters.'],
    ['a short phone number', customer({ phone: '01234567' }), 'Customer phone number is not a valid Malaysian number.'],
    ['a foreign phone number', customer({ phone: '+65 9123 4567' }), 'Customer phone number is not a valid Malaysian number.'],
    ['a bad postcode', customer({ postcode: '5000' }), 'Customer postcode must be 5 digits.'],
    ['no name', customer({ name: ' ' }), 'Customer name is missing.'],
    ['an address that is too long', customer({ address: 'A'.repeat(257) }), 'Customer address is longer than 256 characters.'],
  ])('refuses %s', (_label, changes, problem) => {
    expect(problemsWith(changes)).toEqual([problem]);
  });

  it('lists every problem at once, so staff fix them in one go', () => {
    expect(problemsWith({ weightG: 50, ...customer({ phone: '', postcode: '' }) })).toHaveLength(3);
  });
});

describe('phoneDigits', () => {
  it('keeps the digits only', () => {
    expect(phoneDigits('+60 (12) 345-6789')).toBe('60123456789');
  });
});
