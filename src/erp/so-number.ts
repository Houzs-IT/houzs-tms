const SO_NUMBER = /^(?:[A-Z0-9]+-)?SO-(?:\d{4}-\d{3,}|\d{6})$/;

/**
 * The SO number a text is, as the ERP writes it, or null when the text is not a whole SO number.
 * The ERP has three shapes: `HC-SO-2612-086`, `HC-SO-000509` from before the ERP, and `SO-2607-001` from before companies had a prefix.
 */
export function wholeSoNumber(text: string): string | null {
  const number = text.trim().toUpperCase();
  return SO_NUMBER.test(number) ? number : null;
}
