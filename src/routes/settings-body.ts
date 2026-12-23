import { CONTACT_LIMITS } from '../courier/contact-limits';
import type { CourierContact } from '../courier/courier';
import { isRecord } from '../courier/json';
import { contactProblems, personProblems } from '../courier/parcel-problems';

export interface DeliveryMan {
  name: string;
  phone: string;
}

/** What staff fill in for one warehouse. No delivery man means no WhatsApp on a scan. */
export interface WarehouseSettings {
  sender: CourierContact;
  deliveryMan: DeliveryMan | null;
}

function textsIn<Field extends string>(value: unknown, fields: readonly Field[]): Record<Field, string> | null {
  if (!isRecord(value)) return null;
  const texts = fields.map((field) => [field, value[field]] as const);
  if (!texts.every((entry): entry is readonly [Field, string] => typeof entry[1] === 'string')) return null;
  return Object.fromEntries(texts.map(([field, text]) => [field, text.trim()])) as Record<Field, string>;
}

/** Reads and checks the body of a save. `deliveryMan` must be given, null for none, so leaving it out cannot remove one by accident. */
export function readWarehouseSettings(body: unknown): { settings: WarehouseSettings } | { problems: string[] } {
  const fields = isRecord(body) ? body : {};
  const sender = textsIn(fields['sender'], ['name', 'phone', 'address', 'postcode']);
  const deliveryMan = textsIn(fields['deliveryMan'], ['name', 'phone']);
  if (sender === null) return { problems: ['Sender needs a name, phone, address and postcode.'] };
  if (deliveryMan === null && fields['deliveryMan'] !== null) return { problems: ['Delivery man needs a name and phone, or null for none.'] };
  const problems = [
    ...contactProblems('Sender', sender, CONTACT_LIMITS),
    ...(deliveryMan === null ? [] : personProblems('Delivery man', deliveryMan, CONTACT_LIMITS)),
  ];
  return problems.length > 0 ? { problems } : { settings: { sender, deliveryMan } };
}
