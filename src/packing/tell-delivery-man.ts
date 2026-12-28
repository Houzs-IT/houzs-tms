import { ConnectFlow, type ConnectClient } from '../connect/client';
import { COURIER_NAMES, shownCourier } from '../courier/company-couriers';
import { clockOf, shortSlotWords } from '../courier/malaysia-time';
import { phoneDigits } from '../courier/parcel-problems';
import type { InCompany } from '../db/client';
import { findDeliveryOrders, type DeliveryOrderRow } from '../db/courier-orders';
import { findWarehouseSettings, type CourierSettingsRow } from '../db/courier-settings';
import { findWaitingWhatsapps, saveWhatsappFailed, saveWhatsappSent, stopWhatsapps, takeWhatsappTry } from '../db/scan-whatsapps';
import { findStatusEvents } from '../db/status-events';
import { ScanOutcome, refusalOf } from './scan-parcel';

/** Who sends, and for which company. */
export interface Teller {
  inCompany: InCompany;
  companyId: number;
  companyCode: string;
  connect: ConnectClient;
}

/** How one try ended. NO_ANSWER means Connect is down, so more tries now are of no use. */
export enum TellResult {
  SENT = 'SENT',
  NOT_SENT = 'NOT_SENT',
  NO_ANSWER = 'NO_ANSWER',
}

/** The end of one try. `text` is the message as the delivery man reads it, when Connect gave it. */
export type Told = { result: TellResult.SENT; sentAt: Date; text: string | null } | { result: TellResult.NOT_SENT | TellResult.NO_ANSWER };

const courierName = ({ courier }: DeliveryOrderRow): string => (courier === null ? 'courier' : COURIER_NAMES[shownCourier(courier)]);

const whatsappNumber = (phone: string): string => phoneDigits(phone).replace(/^0/, '60');

const attributesOf = (row: DeliveryOrderRow, { senderName, senderAddress, senderPostcode }: CourierSettingsRow, companyCode: string): Record<string, string> => ({
  company_code: companyCode,
  courier: courierName(row),
  sender_name: senderName,
  pickup_address: `${senderAddress}, ${senderPostcode}`,
  pickup_time: row.pickupSlotStart === null || row.pickupSlotEnd === null ? 'the booked pickup time' : shortSlotWords({ start: row.pickupSlotStart, end: row.pickupSlotEnd }),
  tracking_no: row.trackingNo ?? row.doNumber,
  order_no: row.soNumber ?? row.doNumber,
});

/** Sends the WhatsApp of one scan to the delivery man of the warehouse where the courier collects the parcel. Whoever calls it has the try. */
export async function tellDeliveryMan({ inCompany, companyId, companyCode, connect }: Teller, scanId: string, row: DeliveryOrderRow): Promise<Told> {
  const { warehouseId } = row;
  const settings = warehouseId === null ? null : await inCompany((db) => findWarehouseSettings(db, companyId, warehouseId));
  if (settings === null || settings.deliveryManPhone === null) return { result: TellResult.NOT_SENT };
  const phone = whatsappNumber(settings.deliveryManPhone);
  const answer = await connect.send({ requestId: scanId, flow: ConnectFlow.PARCEL_PACKED, phone, name: settings.deliveryManName ?? 'Delivery man', attributes: attributesOf(row, settings, companyCode) });
  if (!answer.ok) {
    await inCompany((db) => saveWhatsappFailed(db, companyId, { scanId, phone, error: answer.error }));
    return { result: answer.isAnswered ? TellResult.NOT_SENT : TellResult.NO_ANSWER };
  }
  const sentAt = new Date();
  await inCompany((db) => saveWhatsappSent(db, companyId, { scanId, phone, messageId: answer.messageId, sentAt }));
  return { result: TellResult.SENT, sentAt, text: answer.text };
}

/** What staff read after the scan. */
export const toldWords = (told: Told, row: DeliveryOrderRow): string =>
  told.result === TellResult.SENT
    ? `WhatsApp sent to the ${courierName(row)} delivery man at ${clockOf(told.sentAt)}.`
    : `WhatsApp not sent yet. The TMS keeps trying until ${courierName(row)} collects the parcel.`;

const SENDS_AGAIN: ReadonlySet<ScanOutcome | null> = new Set([null, ScanOutcome.ALREADY_PACKED]);

/**
 * Tries the WhatsApps again that were not sent, until the courier collects the parcel or it is cancelled (owner, 2026-12-28).
 * One that staff asked to cancel waits until the courier has answered. When Connect gives no answer, the rest wait for the next run.
 */
export async function sendWaitingWhatsapps(teller: Teller): Promise<void> {
  const { inCompany, companyId } = teller;
  const waiting = await inCompany((db) => findWaitingWhatsapps(db, companyId));
  if (waiting.length === 0) return;
  const doIds = waiting.map(({ doId }) => doId);
  const { rows, events } = await inCompany(async (db) => ({ rows: await findDeliveryOrders(db, companyId, doIds), events: await findStatusEvents(db, companyId, doIds) }));
  const rowOf = new Map(rows.map((row) => [row.id, row]));
  const eventsOf = Map.groupBy(events, ({ deliveryOrderId }) => deliveryOrderId);
  const toStop: string[] = [];
  const toSend: { scanId: string; row: DeliveryOrderRow }[] = [];
  for (const { scanId, doId } of waiting) {
    const row = rowOf.get(doId);
    const refusal = row === undefined ? ScanOutcome.CANCELLED : (refusalOf(row, eventsOf.get(doId) ?? [])?.result ?? null);
    if (row !== undefined && SENDS_AGAIN.has(refusal)) toSend.push({ scanId, row });
    else if (refusal !== ScanOutcome.CANCEL_ASKED) toStop.push(scanId);
  }
  if (toStop.length > 0) await inCompany((db) => stopWhatsapps(db, companyId, toStop));
  for (const { scanId, row } of toSend) {
    if (!(await inCompany((db) => takeWhatsappTry(db, companyId, scanId)))) continue;
    if ((await tellDeliveryMan(teller, scanId, row)).result === TellResult.NO_ANSWER) return;
  }
}
