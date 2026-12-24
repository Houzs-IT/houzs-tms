import { describe, expect, it } from 'vitest';
import { code128Widths } from '../../src/courier/fake/code128';
import { sampleLabel } from '../../src/courier/fake/label';

const parcel = (orderRef: string, trackingNo: string) => ({
  orderRef,
  trackingNo,
  recipientPostcode: '50000',
  weightG: 1_500,
  billedWeightG: 1_500,
  pickupDate: null,
  history: [],
});

describe('code128Widths', () => {
  it('gives start, one symbol per character, check digit and stop', () => {
    expect(code128Widths('PJJ123C').join('')).toBe('211214' + '313121' + '112133' + '112133' + '123221' + '223211' + '221132' + '131321' + '311321' + '2331112');
  });

  it('gives every symbol 11 modules and the stop 13', () => {
    const printable = Array.from({ length: 95 }, (_unused, index) => String.fromCharCode(index + 32)).join('');
    expect(code128Widths(printable).reduce((sum, width) => sum + width, 0)).toBe((1 + 95 + 1) * 11 + 13);
  });

  it('refuses text the barcode cannot hold', () => {
    expect(() => code128Widths('é')).toThrow(RangeError);
  });
});

describe('sampleLabel', () => {
  const text = new TextDecoder().decode(sampleLabel([parcel('REF-(1)', 'FAKE000000000001'), parcel('REF-2', 'FAKE000000000002')]).bytes);

  it('has one page per parcel and says it is a sample', () => {
    expect(text).toContain('/Count 2');
    expect(text.match(/SAMPLE LABEL - DO NOT POST/g)).toHaveLength(2);
    expect(text).toContain(String.raw`(Order ref: REF-\(1\))`);
  });

  it('points every row of its table at the right object', () => {
    const offsets = Array.from(text.matchAll(/^(\d{10}) 00000 n $/gm), (match) => Number(match[1]));
    expect(offsets).toHaveLength(7);
    for (const [index, offset] of offsets.entries()) {
      expect(text.slice(offset).startsWith(`${String(index + 1)} 0 obj`)).toBe(true);
    }
  });
});
