import { SHOWN_COURIERS } from '../courier/company-couriers';
import { findBookingJob, saveBookingJob, saveJobResults, type BookingJobRow } from '../db/booking-jobs';
import { readBooking } from '../routes/booking-body';
import { errorForLog } from '../routes/errors';
import { beingBooked, bookParcels, type BookingRequest } from './book-parcels';
import { bookingContextFor, type Booker, type BookingBindings, type BookingContext } from './context';

/** What goes in the queue: which job, and for whom. The rest is in the job's row. */
export interface BookingMessage extends Booker {
  jobId: string;
}

/** The queue that books in the background (D24). */
export interface BookingQueueBindings {
  BOOKING_QUEUE: { send: (message: BookingMessage) => Promise<unknown> };
}

const forLog = (error: unknown) => (error instanceof Error ? errorForLog(error) : { reason: String(error) });

/** What to do about a DO that someone else is working on, or whose booking was cut off a moment ago. */
export enum WhenBusy {
  TRY_LATER = 'try_later',
  SAY_SO = 'say_so',
}

/** Does what is left of the job and saves the results. A job that is finished is not done again. */
export async function runBookingJob(context: BookingContext, jobId: string, whenBusy: WhenBusy): Promise<BookingJobRow | null> {
  const { inCompany, companyId } = context;
  const job = await inCompany((db) => findBookingJob(db, companyId, jobId));
  if (job === null || job.finishedAt !== null) return job;
  const reading = readBooking(job.request, SHOWN_COURIERS);
  if ('problems' in reading) throw new Error(`booking job ${jobId} cannot be read`);
  const done = new Set(job.results?.map(({ doId }) => doId));
  const { results, busy } = await bookParcels(context, { ...reading, parcels: reading.parcels.filter(({ doId }) => !done.has(doId)) });
  const said = whenBusy === WhenBusy.SAY_SO ? await beingBooked(context, busy) : [];
  return inCompany((db) => saveJobResults(db, companyId, jobId, [...results, ...said]));
}

/** Saves the job and puts it in the queue. False when the queue did not take it: then the caller must run it. */
export async function queueBookingJob(context: BookingContext, queue: BookingQueueBindings['BOOKING_QUEUE'], request: BookingRequest): Promise<{ jobId: string; isQueued: boolean }> {
  const { inCompany, companyId, companyCode, userId } = context;
  const { newOrder, parcels } = request;
  const jobId = crypto.randomUUID();
  const pickupSlot = newOrder === null ? null : { start: newOrder.pickupSlot.start.toISOString(), end: newOrder.pickupSlot.end.toISOString() };
  const stored = { companyCode, courier: newOrder?.courier ?? null, parcels, pickupSlot };
  await inCompany((db) => saveBookingJob(db, companyId, { id: jobId, requestedBy: userId, request: stored }));
  try {
    await queue.send({ companyId, companyCode, userId, jobId });
    return { jobId, isQueued: true };
  } catch (error) {
    console.error({ event: 'booking-queue-refused', jobId, ...forLog(error) });
    return { jobId, isQueued: false };
  }
}

/** Handles a delivery of the queue. A job that stops half way, or that must wait for a DO, is delivered again and carries on where it stopped. */
export async function handleBookingMessages(batch: MessageBatch<BookingMessage>, bindings: BookingBindings): Promise<void> {
  for (const message of batch.messages) {
    const { jobId, ...booker } = message.body;
    try {
      const context = bookingContextFor(bindings, booker);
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
