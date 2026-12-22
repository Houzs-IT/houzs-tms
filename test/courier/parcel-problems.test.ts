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
const PILLOW = { name: 'Pillow', quantity: 2 };
const withBolster = (quantity: number) => ({ items: [PILLOW, { name: 'Bolster', quantity }] });

describe('parcelProblems', () => {
  it.each<[string, Partial<CourierOrder>]>([
    ['a normal parcel', {}],
    ['just over the lowest weight', { weightG: 101 }],
    ['the highest weight', { weightG: 30_000 }],
    ['the longest side', { lengthMm: 1_250, widthMm: 1_250, heightMm: 1_250 }],
    ['a declared value of 0', { declaredValueSen: 0 }],
    ['the longest order ref', { orderRef: 'R'.repeat(31) }],
    ['a landline', customer({ phone: '03-8888 1234' })],
    ['a mobile number with the country code', customer({ phone: '+60 12-345 6789' })],
    ['a 10-digit mobile number', customer({ phone: '012-345 6789' })],
    ['an 11-digit mobile number', customer({ phone: '011-1234 5678' })],
    ['an 11-digit mobile number with the country code', customer({ phone: '+60 11-1234 5678' })],
    ['a Klang Valley landline', customer({ phone: '03-1234 5678' })],
    ['a Penang landline', customer({ phone: '04-123 4567' })],
    ['a Sarawak landline', customer({ phone: '082-123 456' })],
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
    ['an extra 0 in brackets after 60', customer({ phone: '+60 (0)12-345 6789' }), 'Customer phone number is not a valid Malaysian number.'],
    ['an extra 0 after 60', customer({ phone: '+60 012-345 6789' }), 'Customer phone number is not a valid Malaysian number.'],
    ['a phone number of zeros', customer({ phone: '0000000000' }), 'Customer phone number is not a valid Malaysian number.'],
    ['a phone number starting with 00', customer({ phone: '0012345678' }), 'Customer phone number is not a valid Malaysian number.'],
    ['a mobile number with a digit missing', customer({ phone: '012-345 678' }), 'Customer phone number is not a valid Malaysian number.'],
    ['a mobile number with the country code and a digit missing', customer({ phone: '+60 12-345 678' }), 'Customer phone number is not a valid Malaysian number.'],
    ['a landline with a digit too many', customer({ phone: '03-1234 56789' }), 'Customer phone number is not a valid Malaysian number.'],
    ['an item quantity of 0', withBolster(0), 'Bolster: quantity must be a whole number above 0.'],
    ['a negative item quantity', withBolster(-2), 'Bolster: quantity must be a whole number above 0.'],
    ['a missing item quantity', withBolster(Number.NaN), 'Bolster: quantity must be a whole number above 0.'],
    ['half an item', withBolster(1.5), 'Bolster: quantity must be a whole number above 0.'],
    ['an item with no name', { items: [PILLOW, { name: ' ', quantity: 1 }] }, 'Item 2: name is missing.'],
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
