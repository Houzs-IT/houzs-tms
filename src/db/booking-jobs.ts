import { and, asc, eq, gt, gte, isNull, lt, min, sql } from 'drizzle-orm';
import { BEING_BOOKED, BOOKED_AGAIN, type BookingJobRequest, type BookingResult } from '../booking/booking-result';
import type { PickupSlot } from '../courier/courier';
import type { CompanyDatabase } from './client';
import type { ParcelDetails } from './courier-orders';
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

/** The screen stops asking for the answer after 10 minutes, as `contracts/tms.openapi.json` says. What a job ends in after that, nobody reads (D19). */
export const answerReadUntil = ({ createdAt }: Pick<BookingJobRow, 'createdAt'>): Date => new Date(createdAt.getTime() + 10 * 60_000);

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

const resultFor = (results: BookingResult[] | null, doId: string) => results?.find((result) => result.doId === doId);

const LEFT_TO_OTHERS: ReadonlySet<string | undefined> = new Set([BEING_BOOKED, BOOKED_AGAIN]);

function parcelsNotLeftToOthers({ request, results }: Pick<BookingJobRow, 'request' | 'results'>) {
  return request.parcels.filter(({ doId }) => !LEFT_TO_OTHERS.has(resultFor(results, doId)?.error?.message));
}

const madeAtOf = (db: CompanyDatabase, companyId: number, jobId: string) =>
  db
    .select({ createdAt: bookingJobs.createdAt })
    .from(bookingJobs)
    .where(and(eq(bookingJobs.companyId, companyId), eq(bookingJobs.id, jobId)));

const oldestOpenOf = (db: CompanyDatabase, companyId: number) =>
  db
    .select({ createdAt: min(bookingJobs.createdAt) })
    .from(bookingJobs)
    .where(and(eq(bookingJobs.companyId, companyId), makesOrders, isNull(bookingJobs.finishedAt)));

function dosNotDoneIn(jobsOldestFirst: Pick<BookingJobRow, 'request' | 'results'>[]): Set<string> {
  const isDone = new Map(jobsOldestFirst.flatMap((job) => parcelsNotLeftToOthers(job).map(({ doId }) => [doId, resultFor(job.results, doId) !== undefined] as const)));
  return new Set([...isDone.keys()].filter((doId) => isDone.get(doId) === false));
}

/** The DOs whose last job before this one is not done yet, so that job will still make an order for them. */
export async function findDosOfEarlierJobs(db: CompanyDatabase, companyId: number, jobId: string): Promise<Set<string>> {
  const earlier = await db
    .select({ request: bookingJobs.request, results: bookingJobs.results })
    .from(bookingJobs)
    .where(and(eq(bookingJobs.companyId, companyId), makesOrders, gte(bookingJobs.createdAt, oldestOpenOf(db, companyId)), lt(bookingJobs.createdAt, madeAtOf(db, companyId, jobId))))
    .orderBy(asc(bookingJobs.createdAt))
    .prepare('earlier_jobs')
    .execute();
  return dosNotDoneIn(earlier);
}

/** The DOs that a job made after this one was asked to make an order for. One that it left to someone else does not count. */
export async function findDosBookedAgain(db: CompanyDatabase, companyId: number, jobId: string): Promise<Set<string>> {
  const later = await db
    .select({ request: bookingJobs.request, results: bookingJobs.results })
    .from(bookingJobs)
    .where(and(eq(bookingJobs.companyId, companyId), gt(bookingJobs.createdAt, madeAtOf(db, companyId, jobId)), makesOrders))
    .prepare('later_jobs')
    .execute();
  return new Set(later.flatMap((job) => parcelsNotLeftToOthers(job).map(({ doId }) => doId)));
}

/** Which of these DOs the TMS will still make an order for by itself, because the last booking of that DO is not done yet (D19). */
export async function findDosWaiting(db: CompanyDatabase, companyId: number, doIds: string[]): Promise<Set<string>> {
  const jobs = await db
    .select({ request: bookingJobs.request, results: bookingJobs.results })
    .from(bookingJobs)
    .where(and(eq(bookingJobs.companyId, companyId), makesOrders, gte(bookingJobs.createdAt, oldestOpenOf(db, companyId))))
    .orderBy(asc(bookingJobs.createdAt))
    .prepare('jobs_since_oldest_open')
    .execute();
  const notDone = dosNotDoneIn(jobs);
  return new Set(doIds.filter((doId) => notDone.has(doId)));
}

/** What staff asked for the last time they booked a DO. `isTold` when they read in the answer that it was not used, or still wait for that answer. */
export interface LastPress {
  createdAt: Date;
  pickupSlot: PickupSlot | null;
  details: ParcelDetails | null;
  isTold: boolean;
}

/** The last booking of each of these DOs that was asked to make an order, by DO id. */
export async function findLastPresses(db: CompanyDatabase, companyId: number, doIds: string[]): Promise<Map<string, LastPress>> {
  const ids = sql.join(
    doIds.map((doId) => sql`${doId}`),
    sql`, `,
  );
  // shortcut: reads every booking of the company, add an index on the DO ids when there are more than 50,000
  const jobs = await db
    .select()
    .from(bookingJobs)
    .where(and(eq(bookingJobs.companyId, companyId), makesOrders, sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${bookingJobs.request} -> 'parcels') AS parcel WHERE parcel ->> 'doId' IN (${ids}))`))
    .orderBy(asc(bookingJobs.createdAt))
    .prepare('last_presses')
    .execute();
  const pressOf = (job: BookingJobRow, { doId, details }: BookingJobRequest['parcels'][number]): LastPress => {
    const { createdAt, finishedAt, results, request } = job;
    const isRead = (finishedAt?.getTime() ?? Date.now()) < answerReadUntil(job).getTime();
    const result = resultFor(results, doId);
    const isTold = isRead && (result === undefined || (result.note ?? null) !== null);
    const slot = request.pickupSlot;
    return { createdAt, details, isTold, pickupSlot: slot === null ? null : { start: new Date(slot.start), end: new Date(slot.end) } };
  };
  return new Map(jobs.flatMap((job) => job.request.parcels.map((parcel) => [parcel.doId, pressOf(job, parcel)] as const)));
}

/** Adds how these DOs of the job ended. The job is finished once every DO it was asked for has a result. */
export async function saveJobResults(db: CompanyDatabase, companyId: number, jobId: string, results: BookingResult[]): Promise<BookingJobRow | null> {
  const [saved] = await db.select().from(bookingJobs).where(and(eq(bookingJobs.companyId, companyId), eq(bookingJobs.id, jobId))).for('update').prepare('lock_booking_job').execute();
  if (saved === undefined) return null;
  if (results.length === 0) return saved;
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
