import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { CompanyDatabase } from './client';
import { WhatsappSendStatus, scanLog } from './schema';

const NEXT_TRY = sql`now() + interval '5 minutes'`;

/** What the page shows about a parcel's WhatsApp. `sentAt` is null while it is not sent. */
export interface WhatsappState {
  status: WhatsappSendStatus;
  sentAt: Date | null;
}

/** A scan whose WhatsApp is still to be sent. */
export interface WaitingWhatsapp {
  scanId: string;
  doId: string;
}

/** Notes that this scan needs a WhatsApp, and leaves the first try to whoever notes it. The timer tries it after 5 minutes if that never ends. */
export async function askForWhatsapp(db: CompanyDatabase, companyId: number, scanId: string): Promise<void> {
  await db
    .update(scanLog)
    .set({ whatsappStatus: WhatsappSendStatus.FAILED, whatsappNextTryAt: NEXT_TRY })
    .where(and(eq(scanLog.companyId, companyId), eq(scanLog.id, scanId)))
    .prepare('ask_for_whatsapp')
    .execute();
}

/** The scans whose WhatsApp may be tried now. */
export function findWaitingWhatsapps(db: CompanyDatabase, companyId: number): Promise<WaitingWhatsapp[]> {
  return db
    .select({ scanId: scanLog.id, doId: scanLog.deliveryOrderId })
    .from(scanLog)
    .where(and(eq(scanLog.companyId, companyId), sql`${scanLog.whatsappNextTryAt} <= now()`))
    .prepare('waiting_whatsapps')
    .execute();
}

/** Takes the next try, so that no other run sends the same message. False when somebody else has it. */
export async function takeWhatsappTry(db: CompanyDatabase, companyId: number, scanId: string): Promise<boolean> {
  const taken = await db
    .update(scanLog)
    .set({ whatsappNextTryAt: NEXT_TRY })
    .where(and(eq(scanLog.companyId, companyId), eq(scanLog.id, scanId), sql`${scanLog.whatsappNextTryAt} <= now()`))
    .returning({ id: scanLog.id })
    .prepare('take_whatsapp_try')
    .execute();
  return taken.length > 0;
}

/** Stops trying, because the parcel is not waiting for the courier any more. */
export async function stopWhatsapp(db: CompanyDatabase, companyId: number, scanId: string): Promise<void> {
  await db
    .update(scanLog)
    .set({ whatsappNextTryAt: null })
    .where(and(eq(scanLog.companyId, companyId), eq(scanLog.id, scanId)))
    .prepare('stop_whatsapp')
    .execute();
}

/** Saves that Connect sent it, to which number and when. */
export async function saveWhatsappSent(db: CompanyDatabase, companyId: number, { scanId, phone, messageId, sentAt }: { scanId: string; phone: string; messageId: string; sentAt: Date }): Promise<void> {
  await db
    .update(scanLog)
    .set({ whatsappStatus: WhatsappSendStatus.SENT, whatsappPhone: phone, whatsappMessageId: messageId, whatsappSentAt: sentAt, whatsappError: null, whatsappNextTryAt: null })
    .where(and(eq(scanLog.companyId, companyId), eq(scanLog.id, scanId)))
    .prepare('save_whatsapp_sent')
    .execute();
}

/** Saves why it was not sent. The timer tries again. */
export async function saveWhatsappFailed(db: CompanyDatabase, companyId: number, { scanId, phone, error }: { scanId: string; phone: string; error: string }): Promise<void> {
  await db
    .update(scanLog)
    .set({ whatsappPhone: phone, whatsappError: error })
    .where(and(eq(scanLog.companyId, companyId), eq(scanLog.id, scanId)))
    .prepare('save_whatsapp_failed')
    .execute();
}

/** The WhatsApp of each of these parcels. One that needed none is left out. */
export async function findWhatsappStates(db: CompanyDatabase, companyId: number, doIds: string[]): Promise<Map<string, WhatsappState>> {
  if (doIds.length === 0) return new Map();
  const rows = await db
    .select({ doId: scanLog.deliveryOrderId, status: scanLog.whatsappStatus, sentAt: scanLog.whatsappSentAt })
    .from(scanLog)
    .where(and(eq(scanLog.companyId, companyId), inArray(scanLog.deliveryOrderId, doIds), isNotNull(scanLog.whatsappStatus)))
    .orderBy(asc(scanLog.createdAt))
    .prepare('whatsapp_states')
    .execute();
  return new Map(rows.flatMap(({ doId, status, sentAt }) => (status === null ? [] : [[doId, { status, sentAt }] as const])));
}
