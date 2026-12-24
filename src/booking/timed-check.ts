import { findDosBookedAgain, findLostJobs, saveJobResults, type BookingJobRow } from '../db/booking-jobs';
import { findUnfinishedDoIds } from '../db/courier-orders';
import { MAX_PARCELS } from '../routes/booking-body';
import { errorForLog } from '../routes/errors';
import { bookParcels, bookedAgain } from './book-parcels';
import { SystemActor, bookingContextFor, type BookingBindings, type BookingContext } from './context';
import { runBookingJob, sendToQueue, WhenBusy, type BookingQueueBindings } from './jobs';

/** What the check needs. `COMPANIES` in `wrangler.jsonc` names the companies the TMS works for when nobody is signed in, by the ERP's id and code (D19). */
export interface TimedCheckBindings extends BookingBindings, BookingQueueBindings {
  COMPANIES: { id: number; code: string }[];
}

async function logFailure(companyCode: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    console.error({ event: 'timed-check-failed', company: companyCode, ...(error instanceof Error ? errorForLog(error) : { reason: String(error) }) });
  }
}

async function finishTogether(context: BookingContext, doIds: string[]): Promise<void> {
  try {
    await bookParcels(context, { newOrder: null, parcels: doIds.map((doId) => ({ doId, details: null })) });
  } catch (error) {
    if (doIds.length === 1) throw error;
    for (const doId of doIds) await logFailure(context.companyCode, () => finishTogether(context, [doId]));
  }
}

async function finishParcels(context: BookingContext): Promise<void> {
  const { inCompany, companyId } = context;
  const doIds = await inCompany((db) => findUnfinishedDoIds(db, companyId));
  for (let start = 0; start < doIds.length; start += MAX_PARCELS) await finishTogether(context, doIds.slice(start, start + MAX_PARCELS));
}

async function startAgain(context: BookingContext, bindings: TimedCheckBindings, { id: jobId, requestedBy, request }: BookingJobRow): Promise<void> {
  const { inCompany, companyId, companyCode } = context;
  const later = await inCompany((db) => findDosBookedAgain(db, companyId, jobId));
  const replaced = await bookedAgain(
    context,
    request.parcels.map(({ doId }) => doId).filter((doId) => later.has(doId)),
  );
  const job = await inCompany((db) => saveJobResults(db, companyId, jobId, replaced));
  if (job === null || job.finishedAt !== null) return;
  if (await sendToQueue(bindings, { companyId, companyCode, userId: requestedBy, jobId })) return;
  const asRequester = bookingContextFor(bindings, { companyId, companyCode, actor: requestedBy });
  if (!('missing' in asRequester)) await runBookingJob(asRequester, jobId, WhenBusy.TRY_LATER);
}

/**
 * One run of the timer (D19): finishes the bookings that stopped half way, and starts the jobs the queue lost again.
 * A DO that someone is working on is left for the next run. What fails is logged and does not stop the rest: DOs that fail together are tried one by one.
 */
export async function runTimedCheck(bindings: TimedCheckBindings): Promise<void> {
  for (const { id: companyId, code: companyCode } of bindings.COMPANIES) {
    const context = bookingContextFor(bindings, { companyId, companyCode, actor: SystemActor.CRON });
    if ('missing' in context) {
      console.error({ event: 'timed-check-not-set-up', company: companyCode, missing: context.missing });
      continue;
    }
    await logFailure(companyCode, () => finishParcels(context));
    await logFailure(companyCode, async () => {
      for (const job of await context.inCompany((db) => findLostJobs(db, companyId))) await logFailure(companyCode, () => startAgain(context, bindings, job));
    });
  }
}
