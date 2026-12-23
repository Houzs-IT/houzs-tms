import { SHOWN_COURIERS } from '../courier/company-couriers';
import { findBookingJob, finishBookingJob, saveBookingJob, type BookingJobRow } from '../db/booking-jobs';
import { readBooking } from '../routes/booking-body';
import { errorForLog } from '../routes/errors';
import { bookParcels, type BookingRequest } from './book-parcels';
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

/** Does the job and saves its results. A job that is finished is not done again. */
export async function runBookingJob(context: BookingContext, jobId: string): Promise<BookingJobRow | null> {
  const { inCompany, companyId } = context;
  const job = await inCompany((db) => findBookingJob(db, companyId, jobId));
  if (job === null || job.finishedAt !== null) return job;
  const reading = readBooking(job.request, SHOWN_COURIERS);
  if ('problems' in reading) throw new Error(`booking job ${jobId} cannot be read`);
  const results = await bookParcels(context, reading);
  return inCompany((db) => finishBookingJob(db, companyId, jobId, results));
}

/** Saves the job and puts it in the queue. False when the queue did not take it: then the caller must run it. */
export async function queueBookingJob(context: BookingContext, queue: BookingQueueBindings['BOOKING_QUEUE'], request: BookingRequest): Promise<{ jobId: string; isQueued: boolean }> {
  const { inCompany, companyId, companyCode, userId } = context;
  const { courier, parcels, pickupSlot } = request;
  const jobId = crypto.randomUUID();
  const stored = { companyCode, courier, parcels, pickupSlot: { start: pickupSlot.start.toISOString(), end: pickupSlot.end.toISOString() } };
  await inCompany((db) => saveBookingJob(db, companyId, { id: jobId, requestedBy: userId, request: stored }));
  try {
    await queue.send({ companyId, companyCode, userId, jobId });
    return { jobId, isQueued: true };
  } catch (error) {
    console.error({ event: 'booking-queue-refused', jobId, ...forLog(error) });
    return { jobId, isQueued: false };
  }
}

/** Handles a delivery of the queue. A job that stops half way is delivered again, and carries on where it stopped. */
export async function handleBookingMessages(batch: MessageBatch<BookingMessage>, bindings: BookingBindings): Promise<void> {
  for (const message of batch.messages) {
    const { jobId, ...booker } = message.body;
    try {
      const context = bookingContextFor(bindings, booker);
      if ('missing' in context) throw new Error(`a booking needs a connection that is not set up: ${context.missing}`);
      await runBookingJob(context, jobId);
      message.ack();
    } catch (error) {
      console.error({ event: 'booking-job-failed', jobId, delivery: message.attempts, ...forLog(error) });
      message.retry();
    }
  }
}
