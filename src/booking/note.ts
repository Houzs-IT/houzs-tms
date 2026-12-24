import type { PickupSlot } from '../courier/courier';
import { slotWords } from '../courier/malaysia-time';
import type { DeliveryOrderRow } from '../db/courier-orders';

const DETAILS = ['returnWarehouseId', 'weightG', 'lengthMm', 'widthMm', 'heightMm', 'declaredValueSen'] as const;

const startOfNote = (courierName: string) => `${courierName} already has an order for this parcel`;

/** Whether the text on a DO is such a note. It stays there until staff know it (D19). */
export const isNote = (courierName: string, text: string | null): boolean => text?.startsWith(startOfNote(courierName)) === true;

type AskedDetails = Pick<DeliveryOrderRow, (typeof DETAILS)[number]>;

/** What staff must know when the courier's order is not what they asked for last, or null when it is (D24). */
export function noteFor(courierName: string, row: DeliveryOrderRow, asked: { pickupSlot: PickupSlot | null; details: AskedDetails | null }): string | null {
  if (row.pickupSlotStart === null || row.pickupSlotEnd === null) {
    return `${startOfNote(courierName)}, but its pickup time is not known. Please check it with ${courierName}.`;
  }
  const kept = { start: row.pickupSlotStart, end: row.pickupSlotEnd };
  const { pickupSlot, details } = asked;
  const words: string[] = [];
  if (pickupSlot !== null && (pickupSlot.start.getTime() !== kept.start.getTime() || pickupSlot.end.getTime() !== kept.end.getTime())) {
    words.push(`The pickup is on ${slotWords(kept)}. Your choice of ${slotWords(pickupSlot)} was not used.`);
  }
  if (details !== null && DETAILS.some((field) => details[field] !== row[field])) words.push('The weight, size, value or return warehouse you filled in was not used.');
  return words.length === 0 ? null : [`${startOfNote(courierName)}.`, ...words].join(' ');
}
