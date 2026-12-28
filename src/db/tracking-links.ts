import { and, eq, exists, inArray, isNotNull, isNull, ne, notExists, sql } from 'drizzle-orm';
import { CourierStatus } from '../courier/courier';
import type { CompanyDatabase } from './client';
import type { DeliveryOrderRow } from './courier-orders';
import { DeliveryType, DoStatus, WhatsappSendStatus, deliveryOrders, trackingLinkSends, trackingLinks } from './schema';

const NEXT_TRY = sql`now() + interval '5 minutes'`;
const CODE_BYTES = 16;

const isOnTheWay = and(eq(deliveryOrders.deliveryType, DeliveryType.POSTAGE), ne(deliveryOrders.doStatus, DoStatus.CANCELLED), inArray(deliveryOrders.courierStatus, [CourierStatus.IN_TRANSIT, CourierStatus.DELIVERING]));

/** A link that is still to be sent, because of one parcel. */
export interface WaitingLink {
  sendId: string;
  linkId: string;
  soNumber: string;
}

/** The parcel a link is sent for now, and the link's code. */
export interface LinkToSend {
  row: DeliveryOrderRow;
  code: string;
}

function newCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_BYTES));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

/** The working link of this SO. It is made the first time somebody needs it, and stays the same after that (D21). */
export async function workingLink(db: CompanyDatabase, companyId: number, soNumber: string): Promise<{ id: string; code: string }> {
  await db
    .insert(trackingLinks)
    .values({ companyId, soNumber, code: newCode() })
    .onConflictDoNothing({ target: [trackingLinks.companyId, trackingLinks.soNumber], where: sql`revoked_at IS NULL` })
    .prepare('make_link')
    .execute();
  const [link] = await db
    .select({ id: trackingLinks.id, code: trackingLinks.code })
    .from(trackingLinks)
    .where(and(eq(trackingLinks.companyId, companyId), eq(trackingLinks.soNumber, soNumber), isNull(trackingLinks.revokedAt)))
    .prepare('working_link')
    .execute();
  if (link === undefined) throw new Error('The link was revoked while it was made.');
  return link;
}

/** The SO of a working link, or null when the company has no such link. */
export async function soNumberOfCode(db: CompanyDatabase, companyId: number, code: string): Promise<string | null> {
  const [link] = await db
    .select({ soNumber: trackingLinks.soNumber })
    .from(trackingLinks)
    .where(and(eq(trackingLinks.companyId, companyId), eq(trackingLinks.code, code), isNull(trackingLinks.revokedAt)))
    .prepare('so_of_code')
    .execute();
  return link?.soNumber ?? null;
}

/** The parcels on their way to the customer whose SOs are not written down yet. */
export async function findParcelsWithoutLinks(db: CompanyDatabase, companyId: number): Promise<string[]> {
  const known = db
    .select({ id: trackingLinkSends.id })
    .from(trackingLinkSends)
    .where(and(eq(trackingLinkSends.companyId, companyId), eq(trackingLinkSends.deliveryOrderId, deliveryOrders.id)));
  const rows = await db
    .select({ id: deliveryOrders.id })
    .from(deliveryOrders)
    .where(and(eq(deliveryOrders.companyId, companyId), isOnTheWay, notExists(known)))
    .prepare('parcels_without_links')
    .execute();
  return rows.map(({ id }) => id);
}

async function isTold(db: CompanyDatabase, companyId: number, soNumber: string): Promise<boolean> {
  const [sent] = await db
    .select({ id: trackingLinkSends.id })
    .from(trackingLinkSends)
    .innerJoin(trackingLinks, and(eq(trackingLinks.companyId, companyId), eq(trackingLinks.id, trackingLinkSends.trackingLinkId)))
    .where(and(eq(trackingLinkSends.companyId, companyId), eq(trackingLinks.soNumber, soNumber), eq(trackingLinkSends.whatsappStatus, WhatsappSendStatus.SENT)))
    .limit(1)
    .prepare('is_so_told')
    .execute();
  return sent !== undefined;
}

/** Writes down the SOs of a collected parcel, each with its link. The link of an SO whose customer has none yet may be sent now. */
export async function addParcelLinks(db: CompanyDatabase, companyId: number, { doId, soNumbers }: { doId: string; soNumbers: string[] }): Promise<void> {
  for (const soNumber of soNumbers.toSorted()) {
    const { id: trackingLinkId } = await workingLink(db, companyId, soNumber);
    const toSend = (await isTold(db, companyId, soNumber)) ? {} : { whatsappStatus: WhatsappSendStatus.FAILED, whatsappNextTryAt: sql`now()` };
    await db
      .insert(trackingLinkSends)
      .values({ companyId, trackingLinkId, deliveryOrderId: doId, ...toSend })
      .onConflictDoNothing()
      .prepare('add_parcel_link')
      .execute();
  }
}

/** The links that may be sent now. One whose parcel is delivered, cancelled or in trouble is left out. */
export function findWaitingLinks(db: CompanyDatabase, companyId: number): Promise<WaitingLink[]> {
  const parcel = db
    .select({ id: deliveryOrders.id })
    .from(deliveryOrders)
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.id, trackingLinkSends.deliveryOrderId), isOnTheWay));
  return db
    .select({ sendId: trackingLinkSends.id, linkId: trackingLinks.id, soNumber: trackingLinks.soNumber })
    .from(trackingLinkSends)
    .innerJoin(trackingLinks, and(eq(trackingLinks.companyId, companyId), eq(trackingLinks.id, trackingLinkSends.trackingLinkId), isNull(trackingLinks.revokedAt)))
    .where(and(eq(trackingLinkSends.companyId, companyId), sql`${trackingLinkSends.whatsappNextTryAt} <= now()`, exists(parcel)))
    .prepare('waiting_links')
    .execute();
}

async function stopLink(db: CompanyDatabase, companyId: number, linkId: string): Promise<void> {
  await db
    .update(trackingLinkSends)
    .set({ whatsappNextTryAt: null })
    .where(and(eq(trackingLinkSends.companyId, companyId), eq(trackingLinkSends.trackingLinkId, linkId)))
    .prepare('stop_link')
    .execute();
}

/** Takes the next try of a link for all parcels of its SO, so that no two runs send it. Null when it needs no message now. */
export async function takeLinkTry(db: CompanyDatabase, companyId: number, { sendId, linkId, soNumber }: WaitingLink): Promise<LinkToSend | null> {
  const [link] = await db
    .select({ code: trackingLinks.code })
    .from(trackingLinks)
    .where(and(eq(trackingLinks.companyId, companyId), eq(trackingLinks.id, linkId), isNull(trackingLinks.revokedAt)))
    .for('update')
    .prepare('lock_link')
    .execute();
  if (link === undefined) return null;
  if (await isTold(db, companyId, soNumber)) {
    await stopLink(db, companyId, linkId);
    return null;
  }
  const [due] = await db
    .select({ row: deliveryOrders })
    .from(trackingLinkSends)
    .innerJoin(deliveryOrders, and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.id, trackingLinkSends.deliveryOrderId), isOnTheWay))
    .where(and(eq(trackingLinkSends.companyId, companyId), eq(trackingLinkSends.id, sendId), sql`${trackingLinkSends.whatsappNextTryAt} <= now()`))
    .prepare('due_link')
    .execute();
  if (due === undefined) return null;
  await db
    .update(trackingLinkSends)
    .set({ whatsappNextTryAt: NEXT_TRY })
    .where(and(eq(trackingLinkSends.companyId, companyId), eq(trackingLinkSends.trackingLinkId, linkId), isNotNull(trackingLinkSends.whatsappNextTryAt)))
    .prepare('take_link_try')
    .execute();
  return { row: due.row, code: link.code };
}

/** Saves that WhatsApp took the link, to which number and when. The SO's other parcels need no message any more. */
export async function saveLinkSent(db: CompanyDatabase, companyId: number, { sendId, linkId, phone, messageId }: { sendId: string; linkId: string; phone: string; messageId: string }): Promise<void> {
  await db
    .update(trackingLinkSends)
    .set({ whatsappStatus: WhatsappSendStatus.SENT, whatsappPhone: phone, whatsappMessageId: messageId, whatsappSentAt: sql`now()`, whatsappError: null })
    .where(and(eq(trackingLinkSends.companyId, companyId), eq(trackingLinkSends.id, sendId)))
    .prepare('save_link_sent')
    .execute();
  await stopLink(db, companyId, linkId);
}

/** Saves why the link was not sent. The timer tries again. */
export async function saveLinkFailed(db: CompanyDatabase, companyId: number, { sendId, phone, error }: { sendId: string; phone: string | null; error: string }): Promise<void> {
  await db
    .update(trackingLinkSends)
    .set({ whatsappPhone: phone, whatsappError: error })
    .where(and(eq(trackingLinkSends.companyId, companyId), eq(trackingLinkSends.id, sendId)))
    .prepare('save_link_failed')
    .execute();
}
