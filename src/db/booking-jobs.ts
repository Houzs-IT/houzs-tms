import { and, eq, sql } from 'drizzle-orm';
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
