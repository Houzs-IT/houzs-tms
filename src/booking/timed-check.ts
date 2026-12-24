import { findLostJobs, type BookingJobRow } from '../db/booking-jobs';
import { findCompanySettings } from '../db/company-settings';
import { findDeliveryOrders, findUnfinishedDoIds } from '../db/courier-orders';
import { MAX_PARCELS } from '../routes/booking-body';
import { errorForLog } from '../routes/errors';
import { bookEach } from './book-each';
import { SystemActor, bookingContextFor, type BookingBindings, type BookingContext } from './context';
import { finishOrGiveUp, runBookingJob, sendToQueue, WhenBusy, type BookingQueueBindings } from './jobs';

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

async function tellItOf({ inCompany, companyId, erp }: BookingContext, failed: string[]): Promise<void> {
  if (failed.length === 0) return;
  for (const { id, doNumber } of await inCompany((db) => findDeliveryOrders(db, companyId, failed))) {
    await erp.alertCreateFailed({
      title: `Parcel ${doNumber} cannot be finished`,
      body: `The courier may have an order for ${doNumber}, but the TMS fails each time it tries to finish it. It tries again every 15 minutes. The error is in the TMS log.`,
      dedupeKey: `CREATE_FAILED:${String(companyId)}:FINISH:${id}`,
    });
  }
}

async function finishParcels(context: BookingContext): Promise<void> {
  const { inCompany, companyId } = context;
  const doIds = await inCompany((db) => findUnfinishedDoIds(db, companyId));
  const parcels = doIds.map((doId) => ({ doId, details: null }));
  for (let start = 0; start < parcels.length; start += MAX_PARCELS) {
    const { failed } = await bookEach(context, { newOrder: null, parcels: parcels.slice(start, start + MAX_PARCELS) }, null);
    await tellItOf(context, failed);
  }
}

async function startAgain({ companyId, companyCode }: BookingContext, bindings: TimedCheckBindings, { id: jobId, requestedBy, createdAt }: BookingJobRow, retryMinutes: number): Promise<void> {
  const asRequester = bookingContextFor(bindings, { companyId, companyCode, actor: requestedBy });
  if ('missing' in asRequester) return;
  if (Date.now() - createdAt.getTime() >= retryMinutes * 60_000) await finishOrGiveUp(asRequester, jobId, retryMinutes);
  else if (!(await sendToQueue(bindings, { companyId, companyCode, userId: requestedBy, jobId }))) await runBookingJob(asRequester, jobId, WhenBusy.TRY_LATER);
}

async function startLostJobs(context: BookingContext, bindings: TimedCheckBindings): Promise<void> {
  const { inCompany, companyId, companyCode } = context;
  const { jobs, retryMinutes } = await inCompany(async (db) => ({ jobs: await findLostJobs(db, companyId), retryMinutes: (await findCompanySettings(db, companyId)).bookingRetryMinutes }));
  for (const job of jobs) await logFailure(companyCode, () => startAgain(context, bindings, job, retryMinutes));
}

/**
 * One run of the timer (D19): finishes the bookings that stopped half way, and starts the jobs the queue lost again, until the company's time for that is over.
 * A DO that someone is working on is left for the next run. What fails is logged and does not stop the rest.
 */
export async function runTimedCheck(bindings: TimedCheckBindings): Promise<void> {
  for (const { id: companyId, code: companyCode } of bindings.COMPANIES) {
    const context = bookingContextFor(bindings, { companyId, companyCode, actor: SystemActor.CRON });
    if ('missing' in context) {
      console.error({ event: 'timed-check-not-set-up', company: companyCode, missing: context.missing });
      continue;
    }
    await logFailure(companyCode, () => finishParcels(context));
    await logFailure(companyCode, () => startLostJobs(context, bindings));
  }
}
