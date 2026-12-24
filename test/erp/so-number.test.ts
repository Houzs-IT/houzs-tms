import { describe, expect, it } from 'vitest';
import { wholeSoNumber } from '../../src/erp/so-number';

describe('wholeSoNumber', () => {
  it.each([
    ['HC-SO-2612-086', 'HC-SO-2612-086'],
    ['  hc-so-2612-086 ', 'HC-SO-2612-086'],
    ['2990-so-2612-100', '2990-SO-2612-100'],
    ['HC-SO-2612-1000', 'HC-SO-2612-1000'],
    ['hc-so-000509', 'HC-SO-000509'],
    ['so-2607-001', 'SO-2607-001'],
  ])('reads "%s" as %s', (text, number) => {
    expect(wholeSoNumber(text)).toBe(number);
  });

  it.each(['', 'HC-SO-2612', 'HC-SO-2612-08', '2612-086', 'HC-SO', 'HC-DO-2612-086', 'HC-SO-2612-086 Tan', 'HC-SO-2612-086/1', 'Tan Mei Ling', '0123456789', 'SPXMY000000000001'])('does not take "%s" for a whole SO number', (text) => {
    expect(wholeSoNumber(text)).toBeNull();
  });
});
