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

/** Saves how each DO of the job ended. */
export async function finishBookingJob(db: CompanyDatabase, companyId: number, jobId: string, results: BookingResult[]): Promise<BookingJobRow | null> {
  const [job] = await db
    .update(bookingJobs)
    .set({ results, finishedAt: sql`now()` })
    .where(and(eq(bookingJobs.companyId, companyId), eq(bookingJobs.id, jobId)))
    .returning()
    .prepare('finish_booking_job')
    .execute();
  return job ?? null;
}
