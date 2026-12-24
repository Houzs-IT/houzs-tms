import { and, asc, eq, gt, gte, isNull, lt, min, sql } from 'drizzle-orm';
import type { BookingJobRequest, BookingResult } from '../booking/booking-result';
import type { CompanyDatabase } from './client';
import { bookingJobs } from './schema';

export type BookingJobRow = typeof bookingJobs.$inferSelect;

/** Saves a press of the booking button, before anything is done about it. */
export async function saveBookingJob(db: CompanyDatabase, companyId: number, job: { id: string; requestedBy: number; request: BookingJobRequest }): Promise<void> {
  await db
    .insert(bookingJobs)
    .values({ companyId, ...job })
    .prepare('save_booking_job')
    .execute();
}

/** The company's job, or null when it has none with this id. */
export async function findBookingJob(db: CompanyDatabase, companyId: number, jobId: string): Promise<BookingJobRow | null> {
  const [job] = await db
    .select()
    .from(bookingJobs)
    .where(and(eq(bookingJobs.companyId, companyId), eq(bookingJobs.id, jobId)))
    .prepare('booking_job')
    .execute();
  return job ?? null;
}

/** The queue stops delivering a job again after about 6 minutes, so one that is not finished after this long is lost (D19). */
export const LOST_AFTER_MINUTES = 15;

/** The jobs the queue lost, oldest first (D19). */
export function findLostJobs(db: CompanyDatabase, companyId: number): Promise<BookingJobRow[]> {
  return db
    .select()
    .from(bookingJobs)
    .where(and(eq(bookingJobs.companyId, companyId), isNull(bookingJobs.finishedAt), lt(bookingJobs.createdAt, sql`now() - make_interval(mins => ${LOST_AFTER_MINUTES})`)))
    .orderBy(asc(bookingJobs.createdAt))
    .prepare('lost_jobs')
    .execute();
}

const makesOrders = sql`${bookingJobs.request} ->> 'courier' IS NOT NULL`;

/** The DOs that a job made after this one was asked to make an order for. */
export async function findDosBookedAgain(db: CompanyDatabase, companyId: number, jobId: string): Promise<Set<string>> {
  const madeAt = db
    .select({ createdAt: bookingJobs.createdAt })
    .from(bookingJobs)
    .where(and(eq(bookingJobs.companyId, companyId), eq(bookingJobs.id, jobId)));
  const later = await db
    .select({ request: bookingJobs.request })
    .from(bookingJobs)
    .where(and(eq(bookingJobs.companyId, companyId), gt(bookingJobs.createdAt, madeAt), makesOrders))
    .prepare('later_jobs')
    .execute();
  return new Set(later.flatMap(({ request }) => request.parcels.map(({ doId }) => doId)));
}

/** Which of these DOs the TMS will still make an order for by itself, because the last booking of that DO is not done yet (D19). */
export async function findDosWaiting(db: CompanyDatabase, companyId: number, doIds: string[]): Promise<Set<string>> {
  const oldestOpen = db
    .select({ createdAt: min(bookingJobs.createdAt) })
    .from(bookingJobs)
    .where(and(eq(bookingJobs.companyId, companyId), makesOrders, isNull(bookingJobs.finishedAt)));
  const jobs = await db
    .select({ request: bookingJobs.request, results: bookingJobs.results })
    .from(bookingJobs)
    .where(and(eq(bookingJobs.companyId, companyId), makesOrders, gte(bookingJobs.createdAt, oldestOpen)))
    .orderBy(asc(bookingJobs.createdAt))
    .prepare('jobs_since_oldest_open')
    .execute();
  const isWaiting = new Map(jobs.flatMap(({ request, results }) => request.parcels.map(({ doId }) => [doId, results?.some((result) => result.doId === doId) !== true] as const)));
  return new Set(doIds.filter((doId) => isWaiting.get(doId) === true));
}

/** Adds how these DOs of the job ended. The job is finished once every DO it was asked for has a result. */
export async function saveJobResults(db: CompanyDatabase, companyId: number, jobId: string, results: BookingResult[]): Promise<BookingJobRow | null> {
  const [saved] = await db.select().from(bookingJobs).where(and(eq(bookingJobs.companyId, companyId), eq(bookingJobs.id, jobId))).for('update').prepare('lock_booking_job').execute();
  if (saved === undefined) return null;
  const resultOf = new Map([...results, ...(saved.results ?? [])].map((result) => [result.doId, result]));
  const inOrder = saved.request.parcels.flatMap(({ doId }) => resultOf.get(doId) ?? []);
  const isFinished = inOrder.length === saved.request.parcels.length;
  const [job] = await db
    .update(bookingJobs)
    .set({ results: inOrder, finishedAt: saved.finishedAt ?? (isFinished ? sql`now()` : null) })
    .where(and(eq(bookingJobs.companyId, companyId), eq(bookingJobs.id, jobId)))
    .returning()
    .prepare('save_job_results')
    .execute();
  return job ?? null;
}
