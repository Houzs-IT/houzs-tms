import { and, eq, isNull, sql, type AnyColumn } from 'drizzle-orm';
import { findLostJobs } from './booking-jobs';
import type { CompanyDatabase } from './client';
import { AttemptOutcome, WhatsappSendStatus, bookingJobs, createAttempts, scanLog, statusEvents, trackingLinkSends } from './schema';
import { findStatusesToTell } from './status-events';

/** What the IT Hub report shows about one company. */
export interface CompanyHealthFigures {
  openProblems: number;
  whatsappFailed24h: number;
  whatsappStopped24h: number;
  lostJobs: number;
  waitingJobs: number;
  parcelsBooked24h: number;
  statusesProcessed24h: number;
}

const counted = sql<number>`count(*)::int`;
const lastDay = (column: AnyColumn) => sql`${column} >= now() - interval '24 hours'`;

interface WhatsappFigures {
  failed: number;
  stopped: number;
}

async function scanWhatsappFigures(db: CompanyDatabase, companyId: number): Promise<WhatsappFigures> {
  const [row] = await db
    .select({ failed: counted, stopped: sql<number>`count(*) FILTER (WHERE ${scanLog.whatsappNextTryAt} IS NULL)::int` })
    .from(scanLog)
    .where(and(eq(scanLog.companyId, companyId), eq(scanLog.whatsappStatus, WhatsappSendStatus.FAILED), lastDay(scanLog.createdAt)))
    .prepare('health_scan_whatsapps')
    .execute();
  return row ?? { failed: 0, stopped: 0 };
}

async function trackingWhatsappFigures(db: CompanyDatabase, companyId: number): Promise<WhatsappFigures> {
  const [row] = await db
    .select({ failed: counted, stopped: sql<number>`count(*) FILTER (WHERE ${trackingLinkSends.whatsappNextTryAt} IS NULL)::int` })
    .from(trackingLinkSends)
    .where(and(eq(trackingLinkSends.companyId, companyId), eq(trackingLinkSends.whatsappStatus, WhatsappSendStatus.FAILED), lastDay(trackingLinkSends.createdAt)))
    .prepare('health_link_whatsapps')
    .execute();
  return row ?? { failed: 0, stopped: 0 };
}

async function countWaitingJobs(db: CompanyDatabase, companyId: number): Promise<number> {
  const [row] = await db
    .select({ count: counted })
    .from(bookingJobs)
    .where(and(eq(bookingJobs.companyId, companyId), isNull(bookingJobs.finishedAt)))
    .prepare('health_waiting_jobs')
    .execute();
  return row?.count ?? 0;
}

async function countParcelsBooked(db: CompanyDatabase, companyId: number): Promise<number> {
  const [row] = await db
    .select({ count: counted })
    .from(createAttempts)
    .where(and(eq(createAttempts.companyId, companyId), eq(createAttempts.outcome, AttemptOutcome.OK), lastDay(createAttempts.createdAt)))
    .prepare('health_booked_24h')
    .execute();
  return row?.count ?? 0;
}

async function countStatusesProcessed(db: CompanyDatabase, companyId: number): Promise<number> {
  const [row] = await db
    .select({ count: counted })
    .from(statusEvents)
    .where(and(eq(statusEvents.companyId, companyId), lastDay(statusEvents.processedAt)))
    .prepare('health_statuses_24h')
    .execute();
  return row?.count ?? 0;
}

/** One company's figures, read live. The open problems are the same ones whose bells `ringStatusBells` rings. */
export async function companyHealthFigures(db: CompanyDatabase, companyId: number): Promise<CompanyHealthFigures> {
  const openProblems = (await findStatusesToTell(db, companyId, null)).length;
  const scans = await scanWhatsappFigures(db, companyId);
  const links = await trackingWhatsappFigures(db, companyId);
  const lostJobs = (await findLostJobs(db, companyId)).length;
  const waitingJobs = await countWaitingJobs(db, companyId);
  const parcelsBooked24h = await countParcelsBooked(db, companyId);
  const statusesProcessed24h = await countStatusesProcessed(db, companyId);
  return {
    openProblems,
    whatsappFailed24h: scans.failed + links.failed,
    whatsappStopped24h: scans.stopped + links.stopped,
    lostJobs,
    waitingJobs,
    parcelsBooked24h,
    statusesProcessed24h,
  };
}
