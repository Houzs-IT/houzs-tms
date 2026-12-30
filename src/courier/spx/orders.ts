import type { ActualFee, BookedDetails, ExpectedDelivery, FoundParcel, FoundStatus, ParcelToPrice, ParcelToShip, PickupSlot, StatusUpdate } from '../courier';
import { httpsUrlOf, isRecord, numberOf, recordsIn, textOf, type JsonRecord } from '../json';
import { malaysiaDate } from '../malaysia-time';
import { phoneDigits } from '../parcel-problems';
import { SPX_MAX_ITEM_NAME_LENGTH } from './limits';
import { SPX_STATUSES } from './statuses';

/** A pickup window with the values SPX wants back when we book it. */
export interface SpxSlot extends PickupSlot {
  pickupTime: number;
  rangeId: number;
}

const STANDARD_SERVICE = 1;
const SENDER_PAYS = 1;
const NO_COD = 0;
const COLLECT_BY_PICKUP = 1;

const MALAYSIA_OFFSET_MS = 8 * 3_600_000;
const LATEST_UNIX_SECONDS = 9_999_999_999;
const SLOT_DATE = /^(\d{2})-(\d{2})-(\d{4})$/;
const SLOT_RANGE = /^(\d{1,2}):(\d{2})\s*[-–]\s*(\d{1,2}):(\d{2})$/;

const senFrom = (ringgit: number) => Math.round(ringgit * 100);

const gramsFrom = (kilograms: number) => Math.round(kilograms * 1_000);

function sizes(parcel: ParcelToPrice): JsonRecord {
  const sides = { parcel_length: parcel.lengthMm, parcel_width: parcel.widthMm, parcel_height: parcel.heightMm };
  return Object.fromEntries(Object.entries(sides).flatMap(([field, mm]) => (mm === null ? [] : [[field, mm / 10]])));
}

const weightSizeAndValue = (parcel: ParcelToPrice): JsonRecord => ({ parcel_weight: parcel.weightG / 1_000, ...sizes(parcel), parcel_value: parcel.declaredValueSen / 100 });

const parcelInfo = (parcel: ParcelToShip): JsonRecord => ({
  ...weightSizeAndValue(parcel),
  parcel_item_name: parcel.items
    .map(({ name, quantity }) => `${name} x${String(quantity)}`)
    .join(', ')
    .slice(0, SPX_MAX_ITEM_NAME_LENGTH),
  parcel_item_quantity: parcel.items.reduce((total, { quantity }) => total + quantity, 0),
});

/** What SPX needs to price a parcel. No name, phone, item, state or city: SPX does not need the first three here, and we do not keep the last two (D4). */
export const feeCheckFields = (parcel: ParcelToPrice): JsonRecord => ({
  base_info: { service_type: STANDARD_SERVICE },
  sender_info: { sender_detail_address: parcel.sender.address, sender_post_code: parcel.sender.postcode },
  fulfillment_info: { collect_type: COLLECT_BY_PICKUP },
  deliver_info: { deliver_detail_address: parcel.recipient.address, deliver_post_code: parcel.recipient.postcode },
  parcel_info: weightSizeAndValue(parcel),
});

/** The parcel to book, with SPX's own values for the pickup slot. State and city are left out: SPX works them out from the postcode. */
export function orderFields(parcel: ParcelToShip, slot: SpxSlot): JsonRecord {
  const { sender, recipient, returnTo } = parcel;
  return {
    order_id: parcel.orderRef,
    base_info: { service_type: STANDARD_SERVICE },
    sender_info: {
      sender_name: sender.name,
      sender_phone: phoneDigits(sender.phone),
      sender_detail_address: sender.address,
      sender_post_code: sender.postcode,
    },
    fulfillment_info: {
      payment_role: SENDER_PAYS,
      cod_collection: NO_COD,
      collect_type: COLLECT_BY_PICKUP,
      pickup_time: slot.pickupTime,
      pickup_time_range_id: slot.rangeId,
    },
    deliver_info: {
      deliver_name: recipient.name,
      deliver_phone: phoneDigits(recipient.phone),
      deliver_detail_address: recipient.address,
      deliver_post_code: recipient.postcode,
    },
    parcel_info: parcelInfo(parcel),
    return_info: {
      return_name: returnTo.name,
      return_phone: phoneDigits(returnTo.phone),
      return_detail_address: returnTo.address,
      return_post_code: returnTo.postcode,
    },
  };
}

function slotFrom(date: string, day: JsonRecord, slot: JsonRecord): SpxSlot | null {
  const [, dayOfMonth, month, year] = SLOT_DATE.exec(date) ?? [];
  const [, startHour, startMinute, endHour, endMinute] = SLOT_RANGE.exec(textOf(slot['pickup_time_range'])?.trim() ?? '') ?? [];
  const pickupTime = numberOf(day['pickup_time']);
  const rangeId = numberOf(slot['pickup_time_range_id']);
  if (year === undefined || endMinute === undefined || pickupTime === null || rangeId === null) return null;
  const at = (hour: string | undefined, minute: string | undefined) =>
    new Date(Date.UTC(Number(year), Number(month) - 1, Number(dayOfMonth), Number(hour), Number(minute)) - MALAYSIA_OFFSET_MS);
  const start = at(startHour, startMinute);
  const end = at(endHour, endMinute);
  return start < end ? { start, end, pickupTime, rangeId } : null;
}

/** SPX's pickup slots, earliest first, or null when one of them cannot be read. */
export function slotsFrom(data: unknown): SpxSlot[] | null {
  if (!Array.isArray(data)) return null;
  const slots = recordsIn(data).flatMap((day) => recordsIn(day['slots']).map((slot) => slotFrom(textOf(day['date']) ?? '', day, slot)));
  const readable = slots.filter((slot) => slot !== null);
  return readable.length === slots.length ? readable.toSorted((a, b) => a.start.getTime() - b.start.getTime()) : null;
}

/** SPX's own public page of the parcel, or null when it gives no address that people can open safely. */
export const trackingUrlFrom = (fields: JsonRecord): string | null => httpsUrlOf(fields['tracking_link']);

/** SPX's estimate in sen, or null when it gave none. */
export function feeEstimateFrom(order: JsonRecord): number | null {
  const ringgit = numberOf(order['estimated_shipping_fee']);
  return ringgit === null ? null : senFrom(ringgit);
}

const LARGEST_KEPT = 2_147_483_647;

const wholeAboveZero = (whole: number): number | null => (whole > 0 && whole <= LARGEST_KEPT ? whole : null);

/** The charged fee, or null while it is missing or 0, which is how SPX says "not charged yet". A missing or 0 weight does not hide the fee. A number that rounds to 0 or is too large to keep counts as missing. */
export function actualFeeFrom(ringgit: unknown, kilograms: unknown): ActualFee | null {
  const feeSen = wholeAboveZero(senFrom(numberOf(ringgit) ?? 0));
  return feeSen === null ? null : { feeSen, billedWeightG: wholeAboveZero(gramsFrom(numberOf(kilograms) ?? 0)) };
}

/** One status from a webhook message or a route entry, or null when its code is missing or its time is not one in Unix seconds. */
export function statusFrom(entry: JsonRecord): StatusUpdate | null {
  const statusCode = textOf(entry['status_code']);
  const seconds = numberOf(entry['timestamp']);
  if (statusCode === null || seconds === null || seconds <= 0 || seconds > LATEST_UNIX_SECONDS) return null;
  return { status: SPX_STATUSES.get(statusCode)?.status ?? null, statusCode, occurredAt: new Date(seconds * 1_000), raw: entry };
}

function dayFrom(seconds: unknown): string | null {
  const time = numberOf(seconds) ?? 0;
  return time > 0 && time <= LATEST_UNIX_SECONDS ? malaysiaDate(new Date(time * 1_000)) : null;
}

/** When SPX expects to deliver, from `edd_min` and `edd_max`. One of them alone counts for both. Null when it names no day we can read. */
export function expectedDeliveryFrom(fields: JsonRecord): ExpectedDelivery | null {
  const earliest = dayFrom(fields['edd_min']);
  const latest = dayFrom(fields['edd_max']);
  const from = earliest ?? latest;
  const to = latest ?? earliest;
  return from === null || to === null || from > to ? null : { from, to };
}

function bookedDetails(order: JsonRecord): BookedDetails {
  const fulfillment = isRecord(order['fulfillment_info']) ? order['fulfillment_info'] : {};
  const parcel = isRecord(order['parcel_info']) ? order['parcel_info'] : {};
  const above0 = (value: unknown, times: number) => {
    const number = numberOf(value) ?? 0;
    return number > 0 ? Math.round(number * times) : null;
  };
  const pickupSeconds = above0(fulfillment['pickup_time'], 1);
  return {
    pickupDate: pickupSeconds === null || pickupSeconds > LATEST_UNIX_SECONDS ? null : malaysiaDate(new Date(pickupSeconds * 1_000)),
    weightG: above0(parcel['parcel_weight'], 1_000),
    lengthMm: above0(parcel['parcel_length'], 10),
    widthMm: above0(parcel['parcel_width'], 10),
    heightMm: above0(parcel['parcel_height'], 10),
    declaredValueSen: above0(parcel['parcel_value'], 100),
  };
}

/** A parcel from a track reply, or null when it cannot be read. Its current status is always last in the history. */
export function foundParcelFrom(order: JsonRecord): FoundParcel | null {
  const orderRef = textOf(order['order_id']);
  const trackingNo = textOf(order['tracking_no']);
  const currentCode = textOf(order['status_code']);
  if (orderRef === null || trackingNo === null || currentCode === null) return null;
  const booked = bookedDetails(order);
  const expected = expectedDeliveryFrom(isRecord(order['edd_info']) ? order['edd_info'] : {});
  const trackingUrl = trackingUrlFrom(order);
  const isCurrent = (update: StatusUpdate) => Number(update.statusCode === currentCode);
  const routes: FoundStatus[] = recordsIn(order['routes'])
    .map((route) => statusFrom(route))
    .filter((update) => update !== null)
    .toSorted((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || isCurrent(a) - isCurrent(b))
    .map((update) => ({ ...update, isTimeExact: true }));
  const last = routes.at(-1);
  if (last?.statusCode === currentCode) return { orderRef, trackingNo, booked, expected, trackingUrl, history: routes };
  const current: FoundStatus = {
    status: SPX_STATUSES.get(currentCode)?.status ?? null,
    statusCode: currentCode,
    occurredAt: last?.occurredAt ?? null,
    isTimeExact: false,
    raw: { status: order['status'], status_code: order['status_code'] },
  };
  return { orderRef, trackingNo, booked, expected, trackingUrl, history: [...routes, current] };
}
