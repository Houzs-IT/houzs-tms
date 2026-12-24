import { SHOWN_COURIERS } from '../courier/company-couriers';
import { CourierErrorKind } from '../courier/courier';
import { answerReadUntil, findBookingJob, findDosBookedAgain, findDosOfEarlierJobs, saveBookingJob, saveJobResults, type BookingJobRow } from '../db/booking-jobs';
import type { CompanyDatabase } from '../db/client';
import { findDeliveryOrders, lockDeliveryOrders, saveProblem } from '../db/courier-orders';
import { ErpCalls } from '../erp/calls';
import { readBooking } from '../routes/booking-body';
import { errorForLog } from '../routes/errors';
import { bookEach, type NotBooked } from './book-each';
import { GAVE_UP, beingBooked, bookedAgain, gaveUpOn, type BookingRequest } from './book-parcels';
import { bookingContextFor, type BookingBindings, type BookingContext } from './context';

/** What goes in the queue: which job, and for whom. The rest is in the job's row. */
export interface BookingMessage {
  companyId: number;
  companyCode: string;
  userId: number;
  jobId: string;
}

/** The queue that books in the background (D24). */
export interface BookingQueueBindings {
  BOOKING_QUEUE: { send: (message: BookingMessage) => Promise<unknown> };
}

const forLog = (error: unknown) => (error instanceof Error ? errorForLog(error) : { reason: String(error) });

/** What to do about a DO that someone else is working on, or whose booking was cut off a moment ago. `SAY_SO` leaves it to the earlier booking that has it. When no booking has it, it stays open, so the timer books it (D19). */
export enum WhenBusy {
  TRY_LATER = 'try_later',
  SAY_SO = 'say_so',
}

const findRows = async (db: CompanyDatabase, companyId: number, doIds: string[]) => new Map((await findDeliveryOrders(db, companyId, doIds)).map((row) => [row.id, row]));

async function leaveToLaterJobs(db: CompanyDatabase, { companyId, jobId }: { companyId: number; jobId: string }, doIds: string[]): Promise<string[]> {
  await lockDeliveryOrders(db, companyId, doIds);
  const later = await findDosBookedAgain(db, companyId, jobId);
  const rows = await findRows(db, companyId, doIds);
  const replaced = doIds.filter((doId) => later.has(doId)).map((doId) => bookedAgain(doId, rows.get(doId)));
  const answered = new Set((await saveJobResults(db, companyId, jobId, replaced))?.results?.map(({ doId }) => doId));
  return doIds.filter((doId) => !answered.has(doId));
}

async function leaveToEarlierJobs(db: CompanyDatabase, { id, companyId, request }: BookingJobRow, busy: string[]): Promise<BookingJobRow | null> {
  const earlier = await findDosOfEarlierJobs(db, companyId, id);
  const left = busy.filter((doId) => request.courier === null || earlier.has(doId));
  const rows = await findRows(db, companyId, left);
  return saveJobResults(
    db,
    companyId,
    id,
    left.map((doId) => beingBooked(doId, rows.get(doId))),
  );
}

async function bookThese(context: BookingContext, job: BookingJobRow, doIds: Set<string>): Promise<NotBooked> {
  const reading = readBooking(job.request, SHOWN_COURIERS);
  if ('problems' in reading) {
    console.error({ event: 'booking-job-unreadable', jobId: job.id });
    return { busy: [], failed: [...doIds] };
  }
  const { id, companyId } = job;
  const parcels = reading.parcels.filter(({ doId }) => doIds.has(doId));
  return bookEach(
    context,
    { ...reading, parcels },
    {
      readUntil: answerReadUntil(job),
      stillToBook: (db, taken) => leaveToLaterJobs(db, { companyId, jobId: id }, taken),
      save: (db, results) => saveJobResults(db, companyId, id, results),
    },
  );
}

async function workOn(context: BookingContext, jobId: string, whenBusy: WhenBusy): Promise<{ job: BookingJobRow | null; failed: string[] }> {
  const { inCompany, companyId } = context;
  const job = await inCompany((db) => findBookingJob(db, companyId, jobId));
  if (job === null || job.finishedAt !== null) return { job, failed: [] };
  const done = new Set(job.results?.map(({ doId }) => doId));
  const left = job.request.parcels.map(({ doId }) => doId).filter((doId) => !done.has(doId));
  const { busy, failed } = await bookThese(context, job, new Set(left));
  return inCompany(async (db) => {
    const open = new Set(await leaveToLaterJobs(db, { companyId, jobId }, left));
    const stillBusy = whenBusy === WhenBusy.SAY_SO ? busy.filter((doId) => open.has(doId)) : [];
    return { job: await leaveToEarlierJobs(db, job, stillBusy), failed: failed.filter((doId) => open.has(doId)) };
  });
}

/**
 * Does what is left of the job and saves the results. A job that is finished is not done again.
 * A DO that staff booked again since is left to the later booking, so old details never replace new ones (D19).
 */
export async function runBookingJob(context: BookingContext, jobId: string, whenBusy: WhenBusy): Promise<BookingJobRow | null> {
  return (await workOn(context, jobId, whenBusy)).job;
}

/**
 * Tries a job for the last time, because it has failed for `minutes` (D19). IT hears which DOs still fail, and only then do they get their result, so "IT has been told" is always true.
 * When the ERP cannot ring IT, the job stays open for the next run.
 */
export async function finishOrGiveUp(context: BookingContext, jobId: string, minutes: number): Promise<void> {
  const { inCompany, companyId, erp } = context;
  const { failed } = await workOn(context, jobId, WhenBusy.TRY_LATER);
  const [firstFailed] = failed;
  if (firstFailed === undefined) return;
  const rows = await inCompany((db) => findRows(db, companyId, failed));
  const isTold = await erp.alertCreateFailed({
    title: 'Parcels could not be booked',
    body: `The TMS tried for ${String(minutes)} minutes and gave up on ${failed.map((doId) => rows.get(doId)?.doNumber ?? doId).join(', ')}. The error is in the TMS log, under booking job ${jobId}.`,
    dedupeKey: `CREATE_FAILED:${String(companyId)}:${jobId}:${firstFailed}`,
  });
  if (!isTold) return;
  await inCompany(async (db) => {
    const open = await leaveToLaterJobs(db, { companyId, jobId }, failed);
    for (const doId of open) await saveProblem(db, companyId, doId, { kind: CourierErrorKind.SYSTEM, message: GAVE_UP });
    const now = await findRows(db, companyId, open);
    const results = open.map((doId) => gaveUpOn(doId, now.get(doId)));
    await saveJobResults(db, companyId, jobId, results);
  });
}

/** Puts a saved job in the queue. False when the queue did not take it: then the caller must run it. */
export async function sendToQueue({ BOOKING_QUEUE }: BookingQueueBindings, message: BookingMessage): Promise<boolean> {
  try {
    await BOOKING_QUEUE.send(message);
    return true;
  } catch (error) {
    console.error({ event: 'booking-queue-refused', jobId: message.jobId, ...forLog(error) });
    return false;
  }
}

/** Saves the job and puts it in the queue. When `isQueued` is false the caller must run it. */
export async function queueBookingJob(
  { inCompany, companyId, companyCode }: BookingContext,
  queue: BookingQueueBindings,
  { userId, request }: { userId: number; request: BookingRequest },
): Promise<{ jobId: string; isQueued: boolean }> {
  const { newOrder, parcels } = request;
  const jobId = crypto.randomUUID();
  const pickupSlot = newOrder === null ? null : { start: newOrder.pickupSlot.start.toISOString(), end: newOrder.pickupSlot.end.toISOString() };
  const stored = { companyCode, courier: newOrder?.courier ?? null, parcels, pickupSlot };
  await inCompany((db) => saveBookingJob(db, companyId, { id: jobId, requestedBy: userId, request: stored }));
  return { jobId, isQueued: await sendToQueue(queue, { companyId, companyCode, userId, jobId }) };
}

/** Handles a delivery of the queue. A job that stops half way, or that must wait for a DO, is delivered again and carries on where it stopped. */
export async function handleBookingMessages(batch: MessageBatch<BookingMessage>, bindings: BookingBindings): Promise<void> {
  const calls = new ErpCalls();
  for (const message of batch.messages) {
    const { jobId, userId, ...company } = message.body;
    try {
      const context = bookingContextFor(bindings, { ...company, actor: userId }, calls);
      if ('missing' in context) throw new Error(`a booking needs a connection that is not set up: ${context.missing}`);
      const job = await runBookingJob(context, jobId, WhenBusy.TRY_LATER);
      if (job?.finishedAt === null) message.retry();
      else message.ack();
    } catch (error) {
      console.error({ event: 'booking-job-failed', jobId, delivery: message.attempts, ...forLog(error) });
      message.retry();
    }
  }
}
