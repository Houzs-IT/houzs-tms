import type { ShownCourier } from '../courier/company-couriers';
import type { PickupSlot } from '../courier/courier';
import { isRecord, type JsonRecord } from '../courier/json';
import type { ParcelDetails } from '../db/courier-orders';
import { MAX_REASON_LENGTH, isUuid, type ErpNewDraft } from '../erp/client';
import type { ParcelToEstimate } from '../fees/estimate';

/** How many parcels one booking takes. */
export const MAX_PARCELS = 100;
const MAX_INTEGER = 2_147_483_647;

/** One parcel to make a draft for. */
export interface NewParcel extends ErpNewDraft {
  details: ParcelDetails;
}

const wholeFrom = (least: number, value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= least && value <= MAX_INTEGER;

const idIn = (value: unknown): string | null => (typeof value === 'string' && isUuid(value) ? value.toLowerCase() : null);

function readDetails(value: unknown): { details: ParcelDetails } | { problems: string[] } {
  const fields = isRecord(value) ? value : {};
  const { weightG, lengthMm, widthMm, heightMm, declaredValueSen } = fields;
  const returnWarehouseId = idIn(fields['returnWarehouseId']);
  const isSize = (size: unknown): size is number | null => size === null || wholeFrom(1, size);
  const problems: string[] = [];
  if (returnWarehouseId === null) problems.push('Pick a return warehouse.');
  if (!wholeFrom(1, weightG)) problems.push('Weight must be whole grams above 0.');
  if (!isSize(lengthMm) || !isSize(widthMm) || !isSize(heightMm)) problems.push('Length, width and height must be whole mm above 0, or null when not measured.');
  if (!wholeFrom(0, declaredValueSen)) problems.push('Declared value must be whole sen, 0 or more.');
  if (returnWarehouseId === null || !wholeFrom(1, weightG) || !isSize(lengthMm) || !isSize(widthMm) || !isSize(heightMm) || !wholeFrom(0, declaredValueSen)) return { problems };
  return { details: { returnWarehouseId, weightG, lengthMm, widthMm, heightMm, declaredValueSen } };
}

function readLines(value: unknown): ErpNewDraft['lines'] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const lines = value.flatMap((line) => {
    const soItemId = isRecord(line) ? idIn(line['soItemId']) : null;
    const qty: unknown = isRecord(line) ? line['qty'] : null;
    return soItemId !== null && wholeFrom(1, qty) ? [{ soItemId, qty }] : [];
  });
  return lines.length === value.length ? lines : null;
}

function readAddressSo(value: unknown): { addressSoNumber: string | null } | null {
  if (value === undefined || value === null) return { addressSoNumber: null };
  const addressSoNumber = typeof value === 'string' ? value.trim() : '';
  return addressSoNumber === '' ? null : { addressSoNumber };
}

function readNewParcel(value: unknown): { parcel: NewParcel } | { problems: string[] } {
  const fields = isRecord(value) ? value : {};
  const warehouseId = idIn(fields['warehouseId']);
  const lines = readLines(fields['lines']);
  const picked = readAddressSo(fields['addressSoNumber']);
  const reading = readDetails(fields['details']);
  const problems = 'problems' in reading ? reading.problems : [];
  if (warehouseId === null) problems.unshift('Pick a warehouse.');
  if (lines === null) problems.unshift('Pick at least one item, each with a whole quantity above 0.');
  if (picked === null) problems.push('Pick the SO whose address the parcel uses.');
  if (warehouseId === null || lines === null || picked === null || 'problems' in reading) return { problems };
  return { parcel: { warehouseId, lines, ...picked, details: reading.details } };
}

function readSlot(value: unknown): PickupSlot | null {
  const { start, end } = isRecord(value) ? value : {};
  if (typeof start !== 'string' || typeof end !== 'string') return null;
  const slot = { start: new Date(start), end: new Date(end) };
  return slot.start.getTime() < slot.end.getTime() ? slot : null;
}

const readCourier = (fields: JsonRecord, active: ShownCourier[]) => active.find((code) => code === fields['courier']);

function readNewOrder(fields: JsonRecord, active: ShownCourier[]): { courier: ShownCourier; pickupSlot: PickupSlot } | { problems: string[] } {
  const courier = readCourier(fields, active);
  if (courier === undefined) return { problems: [NO_COURIER] };
  const pickupSlot = readSlot(fields['pickupSlot']);
  return pickupSlot === null ? { problems: ['Pick a pickup slot.'] } : { courier, pickupSlot };
}

function parcelListIn(fields: JsonRecord): unknown[] | null {
  const list = fields['parcels'];
  return Array.isArray(list) && list.length > 0 && list.length <= MAX_PARCELS ? list : null;
}

const NO_COURIER = 'Pick a courier.';
const WRONG_COUNT = `Send 1 to ${String(MAX_PARCELS)} parcels at a time.`;

/** The words for a problem of one parcel in a list, counted from 1. */
export const parcelProblem = (index: number, problems: string[]): string => `Parcel ${String(index + 1)}: ${problems.join(' ')}`;

/** Reads the body that makes drafts. Whether the courier takes the weight and size is not checked here. */
export function readNewParcels(body: unknown, active: ShownCourier[]): { courier: ShownCourier; parcels: NewParcel[] } | { problems: string[] } {
  const fields = isRecord(body) ? body : {};
  const courier = readCourier(fields, active);
  if (courier === undefined) return { problems: [NO_COURIER] };
  const reading = readParcelsWith(fields, readNewParcel);
  return 'problems' in reading ? reading : { courier, parcels: reading.parcels };
}

function readParcelToEstimate(value: unknown): { parcel: ParcelToEstimate } | { problems: string[] } {
  const fields = isRecord(value) ? value : {};
  const warehouseId = idIn(fields['warehouseId']);
  const { address, postcode } = isRecord(fields['recipient']) ? fields['recipient'] : {};
  const isText = (text: unknown): text is string | null => text === null || typeof text === 'string';
  const reading = readDetails(fields['details']);
  const problems = 'problems' in reading ? reading.problems : [];
  if (!isText(address) || !isText(postcode)) problems.unshift('Send the customer address and postcode, or null when there is none.');
  if (warehouseId === null) problems.unshift('Pick a warehouse.');
  if (warehouseId === null || !isText(address) || !isText(postcode) || 'problems' in reading) return { problems };
  return { parcel: { warehouseId, recipient: { address: address?.trim() ?? '', postcode: postcode?.trim() ?? '' }, details: reading.details } };
}

function readParcelsWith<T>(fields: JsonRecord, read: (value: unknown) => { parcel: T } | { problems: string[] }): { parcels: T[] } | { problems: string[] } {
  const list = parcelListIn(fields);
  if (list === null) return { problems: [WRONG_COUNT] };
  const readings = list.map(read);
  const problems = readings.flatMap((reading, index) => ('problems' in reading ? [parcelProblem(index, reading.problems)] : []));
  if (problems.length > 0) return { problems };
  return { parcels: readings.flatMap((reading) => ('parcel' in reading ? [reading.parcel] : [])) };
}

/** Reads the body that asks for fee estimates. What the courier would refuse is not checked here. */
export function readFeeEstimates(body: unknown, active: ShownCourier[]): { courier: ShownCourier; parcels: ParcelToEstimate[] } | { problems: string[] } {
  const fields = isRecord(body) ? body : {};
  const courier = readCourier(fields, active);
  if (courier === undefined) return { problems: [NO_COURIER] };
  const reading = readParcelsWith(fields, readParcelToEstimate);
  return 'problems' in reading ? reading : { courier, parcels: reading.parcels };
}

/** Reads the body that books drafts. Without a courier and a slot it only finishes the orders a courier already has. */
export function readBooking(
  body: unknown,
  active: ShownCourier[],
): { newOrder: { courier: ShownCourier; pickupSlot: PickupSlot } | null; parcels: { doId: string; details: ParcelDetails | null }[] } | { problems: string[] } {
  const fields = isRecord(body) ? body : {};
  const newOrder = fields['courier'] === null && fields['pickupSlot'] === null ? null : readNewOrder(fields, active);
  if (newOrder !== null && 'problems' in newOrder) return newOrder;
  const list = parcelListIn(fields);
  if (list === null) return { problems: [WRONG_COUNT] };
  const problems: string[] = [];
  const parcels: { doId: string; details: ParcelDetails | null }[] = [];
  for (const [index, entry] of list.entries()) {
    const doId = isRecord(entry) ? idIn(entry['doId']) : null;
    const given: unknown = isRecord(entry) ? entry['details'] : undefined;
    const reading = given === null ? { details: null } : readDetails(given);
    if (doId === null) problems.push(parcelProblem(index, ['The delivery order id is not valid.']));
    else if (parcels.some((parcel) => parcel.doId === doId)) problems.push(parcelProblem(index, ['This delivery order is in the list twice.']));
    else if ('problems' in reading) problems.push(parcelProblem(index, reading.problems));
    else parcels.push({ doId, details: reading.details });
  }
  return problems.length > 0 ? { problems } : { newOrder, parcels };
}

function readWithReason(body: unknown, noReason: string): { doId: string; reason: string } | { problem: string } {
  const fields = isRecord(body) ? body : {};
  const doId = idIn(fields['doId']);
  const given = fields['reason'];
  const reason = typeof given === 'string' ? given.trim() : '';
  if (doId === null) return { problem: 'The delivery order id is not valid.' };
  if (reason === '') return { problem: noReason };
  return reason.length > MAX_REASON_LENGTH ? { problem: `The reason can have at most ${String(MAX_REASON_LENGTH)} characters.` } : { doId, reason };
}

/** Reads the body that cancels a parcel. */
export const readCancel = (body: unknown) => readWithReason(body, 'Say why the parcel is cancelled.');

/** Reads the body that marks a parcel as picked up. */
export const readMarkPickedUp = (body: unknown) => readWithReason(body, 'Say how you know that the parcel was collected.');
