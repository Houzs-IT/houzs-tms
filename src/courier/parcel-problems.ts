import type { CourierContact, CourierLimits, CourierPlace, ParcelItem, ParcelToPrice, ParcelToShip } from './courier';

const MALAYSIAN_PHONE = /^(0|60)(1\d{8,9}|[2-9]\d{7,8})$/;
const MALAYSIAN_POSTCODE = /^\d{5}$/;

/** Digits only, as couriers want it: `+60 12-345 6789` becomes `60123456789`. */
export function phoneDigits(phone: string): string {
  return phone.replace(/[\s()+-]/g, '');
}

/** A Malaysian number as WhatsApp wants it, starting with 60. */
export const whatsappNumber = (phone: string): string => phoneDigits(phone).replace(/^0/, '60');

/** What is wrong with a name and phone number. */
export function personProblems(who: string, person: Pick<CourierContact, 'name' | 'phone'>, limits: Pick<CourierLimits, 'maxNameLength'>): string[] {
  const problems: string[] = [];
  if (person.name.trim() === '') problems.push(`${who} name is missing.`);
  if (person.name.length > limits.maxNameLength) problems.push(`${who} name is longer than ${String(limits.maxNameLength)} characters.`);
  if (!MALAYSIAN_PHONE.test(phoneDigits(person.phone))) problems.push(`${who} phone number is not a valid Malaysian number.`);
  return problems;
}

function placeProblems(who: string, place: CourierPlace, limits: Pick<CourierLimits, 'maxAddressLength'>): string[] {
  const problems: string[] = [];
  if (place.address.trim() === '') problems.push(`${who} address is missing.`);
  if (place.address.length > limits.maxAddressLength) problems.push(`${who} address is longer than ${String(limits.maxAddressLength)} characters.`);
  if (!MALAYSIAN_POSTCODE.test(place.postcode)) problems.push(`${who} postcode must be 5 digits.`);
  return problems;
}

/** What is wrong with a sender, recipient or return address. */
export const contactProblems = (who: string, contact: CourierContact, limits: Pick<CourierLimits, 'maxNameLength' | 'maxAddressLength'>): string[] => [
  ...personProblems(who, contact, limits),
  ...placeProblems(who, contact, limits),
];

/** What is wrong with a weight and size, for this courier. */
export function weightAndSizeProblems(parcel: Pick<ParcelToPrice, 'weightG' | 'lengthMm' | 'widthMm' | 'heightMm'>, limits: CourierLimits): string[] {
  const problems: string[] = [];
  if (!(parcel.weightG > limits.weightOverG)) problems.push(`Weight must be over ${String(limits.weightOverG / 1000)} kg.`);
  if (parcel.weightG > limits.maxWeightG) problems.push(`Weight is over ${String(limits.maxWeightG / 1000)} kg. Split the parcel.`);
  const sides = [parcel.lengthMm, parcel.widthMm, parcel.heightMm].filter((side) => side !== null);
  if (sides.some((side) => !(side > 0))) problems.push('Length, width and height must be more than 0.');
  if (sides.some((side) => side > limits.maxSideMm)) problems.push(`One side is over ${String(limits.maxSideMm / 10)} cm. Split the parcel.`);
  return problems;
}

function itemProblems(items: ParcelItem[]): string[] {
  if (items.length === 0) return ['The parcel has no items.'];
  return items.flatMap(({ name, quantity }, index) => {
    const position = `Item ${String(index + 1)}`;
    const isUnnamed = name.trim() === '';
    const problems: string[] = [];
    if (isUnnamed) problems.push(`${position}: name is missing.`);
    if (!Number.isInteger(quantity) || quantity <= 0) problems.push(`${isUnnamed ? position : name}: quantity must be a whole number above 0.`);
    return problems;
  });
}

const valueProblems = ({ declaredValueSen }: ParcelToPrice) => (declaredValueSen >= 0 ? [] : ['Declared value cannot be negative.']);

/** Everything wrong with a parcel before the courier is asked for its price. */
export const priceProblems = (parcel: ParcelToPrice, limits: CourierLimits): string[] => [
  ...placeProblems('Sender', parcel.sender, limits),
  ...placeProblems('Customer', parcel.recipient, limits),
  ...weightAndSizeProblems(parcel, limits),
  ...valueProblems(parcel),
];

/** Everything wrong with a parcel before it goes to the courier, in words Purchasing can act on. Empty means it can be sent. */
export function parcelProblems(parcel: ParcelToShip, limits: CourierLimits): string[] {
  const problems = [
    ...contactProblems('Sender', parcel.sender, limits),
    ...contactProblems('Customer', parcel.recipient, limits),
    ...contactProblems('Return', parcel.returnTo, limits),
    ...weightAndSizeProblems(parcel, limits),
    ...itemProblems(parcel.items),
  ];
  if (parcel.orderRef === '' || parcel.orderRef.length > limits.maxOrderRefLength) {
    problems.push(`Order reference must be 1 to ${String(limits.maxOrderRefLength)} characters.`);
  }
  return [...problems, ...valueProblems(parcel)];
}
