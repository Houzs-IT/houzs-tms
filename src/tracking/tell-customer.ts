import type { BookingContext } from '../booking/context';
import { chunksOf } from '../chunks';
import { ConnectFlow, connectClientFrom, type ConnectBindings, type ConnectClient } from '../connect/client';
import { COURIER_NAMES, shownCourier } from '../courier/company-couriers';
import { whatsappNumber } from '../courier/parcel-problems';
import { findWarehouseSettings } from '../db/courier-settings';
import { addParcelLinks, findParcelsWithoutLinks, findWaitingLinks, saveLinkFailed, saveLinkSent, takeLinkTry, type LinkToSend, type WaitingLink } from '../db/tracking-links';
import { DOS_PER_CALL, ErpFailure, type ErpClient } from '../erp/client';
import { shuffled } from '../shuffled';

/** What sending a link needs. `TRACKING_PAGE_URL` is the address of the ERP's page for customers, and stays unset until that page is live (D21). */
export interface TrackingBindings extends ConnectBindings {
  TRACKING_PAGE_URL?: string;
}

function trackingPageFrom({ TRACKING_PAGE_URL }: TrackingBindings): string | null {
  if (TRACKING_PAGE_URL === undefined || TRACKING_PAGE_URL === '') return null;
  const url = URL.parse(TRACKING_PAGE_URL);
  if (url?.protocol === 'https:') return url.href.replace(/\/$/, '');
  console.error({ event: 'tracking-page-address-not-usable' });
  return null;
}

async function soNumbersOfAllOrHalf(erp: ErpClient, doIds: string[]): Promise<Map<string, string[]> | null> {
  const answer = await erp.soNumbersOfDos(doIds);
  if (answer.ok) return answer.value;
  if (doIds.length === 1 || answer.failure === ErpFailure.REFUSED) return null;
  return soNumbersOfAllOrHalf(erp, doIds.slice(0, Math.floor(doIds.length / 2)));
}

async function writeDownLinks({ inCompany, companyId, erp }: BookingContext): Promise<void> {
  const doIds = shuffled(await inCompany((db) => findParcelsWithoutLinks(db, companyId)));
  for (const some of chunksOf(doIds, DOS_PER_CALL)) {
    const found = await soNumbersOfAllOrHalf(erp, some);
    if (found === null) return;
    for (const [doId, soNumbers] of found) await inCompany((db) => addParcelLinks(db, companyId, { doId, soNumbers }));
  }
}

interface Sender {
  connect: ConnectClient;
  page: string;
}

async function send({ inCompany, companyId, companyCode }: BookingContext, { connect, page }: Sender, waiting: WaitingLink, { row, code }: LinkToSend): Promise<{ isConnectUp: boolean }> {
  const { sendId, linkId, soNumber } = waiting;
  const { warehouseId, phone: customerPhone, courier } = row;
  const settings = warehouseId === null ? null : await inCompany((db) => findWarehouseSettings(db, companyId, warehouseId));
  const phone = customerPhone === null ? '' : whatsappNumber(customerPhone);
  if (settings === null || phone === '') {
    const error = phone === '' ? 'The DO has no phone number.' : 'The warehouse has no sender in the settings.';
    await inCompany((db) => saveLinkFailed(db, companyId, { sendId, phone: null, error }));
    return { isConnectUp: true };
  }
  const attributes = {
    company_code: companyCode,
    customer_name: row.customerName,
    courier: courier === null ? 'courier' : COURIER_NAMES[shownCourier(courier)],
    order_no: soNumber,
    tracking_link: `${page}/${code}`,
    sender_name: settings.senderName,
  };
  const answer = await connect.send({ requestId: linkId, flow: ConnectFlow.TRACKING_LINK, phone, name: row.customerName, attributes });
  if (answer.ok) {
    await inCompany((db) => saveLinkSent(db, companyId, { sendId, linkId, phone, messageId: answer.messageId }));
    return { isConnectUp: true };
  }
  await inCompany((db) => saveLinkFailed(db, companyId, { sendId, phone, error: answer.error }));
  return { isConnectUp: answer.isAnswered };
}

/**
 * Sends each SO's tracking link to its customer once, after the courier collected its first parcel (D21). One that could not be sent is tried again in every run, until the SO's parcels are delivered (owner, 2026-12-28).
 * One DO without an SO makes the ERP fail the whole list. Then half of the list is asked for, and the other half waits for a later run.
 * Nothing is sent while Connect or the page's address is not set. When Connect gives no answer, the rest wait for the next run, in another order.
 */
export async function sendTrackingLinks(context: BookingContext, bindings: TrackingBindings): Promise<void> {
  const { inCompany, companyId } = context;
  const connect = connectClientFrom(bindings);
  const page = trackingPageFrom(bindings);
  if (connect === null || page === null) return;
  await writeDownLinks(context);
  for (const waiting of shuffled(await inCompany((db) => findWaitingLinks(db, companyId)))) {
    const toSend = await inCompany((db) => takeLinkTry(db, companyId, waiting));
    if (toSend !== null && !(await send(context, { connect, page }, waiting, toSend)).isConnectUp) return;
  }
}
