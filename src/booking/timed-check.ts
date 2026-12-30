import { connectClientFrom } from '../connect/client';
import { findLostJobs, type BookingJobRow } from '../db/booking-jobs';
import { findCompanySettings } from '../db/company-settings';
import { findDeliveryOrders, findUnfinishedDoIds } from '../db/courier-orders';
import { findLeftPushIds } from '../db/courier-pushes';
import { ErpCalls } from '../erp/calls';
import { ringLatePickupBells } from '../packing/late-pickup';
import { sendWaitingWhatsapps } from '../packing/tell-delivery-man';
import { MAX_PARCELS } from '../routes/booking-body';
import { ringHighFeeBells } from '../fees/high-fee';
import { errorForLog } from '../routes/errors';
import { shuffled } from '../shuffled';
import { ringStatusBells } from '../statuses/bells';
import { workOnMessage } from '../statuses/queue';
import { checkStatuses } from '../statuses/status-check';
import { sendTrackingLinks, type TrackingBindings } from '../tracking/tell-customer';
import { bookEach } from './book-each';
import type { Company } from './companies';
import { SystemActor, bookingContextFor, type BookingBindings, type BookingContext } from './context';
import { finishOrGiveUp, runBookingJob, sendToQueue, WhenBusy, type BookingQueueBindings } from './jobs';

/** What the check needs. `COMPANIES` in `wrangler.jsonc` names the companies the TMS works for when nobody is signed in (D19). */
export interface TimedCheckBindings extends BookingBindings, BookingQueueBindings, TrackingBindings {
  COMPANIES: Company[];
}

async function logFailure(companyCode: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    console.error({ event: 'timed-check-failed', company: companyCode, ...(error instanceof Error ? errorForLog(error) : { reason: String(error) }) });
  }
}

interface Run {
  bindings: TimedCheckBindings;
  calls: ErpCalls;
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
  const parcels = shuffled(doIds).map((doId) => ({ doId, details: null }));
  for (let start = 0; start < parcels.length; start += MAX_PARCELS) {
    const { failed } = await bookEach(context, { newOrder: null, parcels: parcels.slice(start, start + MAX_PARCELS) }, null);
    await tellItOf(context, failed);
  }
}

async function workOnLeftPushes({ inCompany, companyId, companyCode }: BookingContext, { bindings, calls }: Run): Promise<void> {
  for (const pushId of shuffled(await inCompany((db) => findLeftPushIds(db, companyId)))) await workOnMessage(bindings, { companyId, companyCode, pushId }, calls);
}

async function tellDeliveryMen({ inCompany, companyId, companyCode }: BookingContext, { bindings }: Run): Promise<void> {
  const connect = connectClientFrom(bindings);
  if (connect !== null) await sendWaitingWhatsapps({ inCompany, companyId, companyCode, connect });
}

async function followParcels(context: BookingContext, run: Run): Promise<void> {
  const { companyCode } = context;
  await logFailure(companyCode, () => workOnLeftPushes(context, run));
  await logFailure(companyCode, () => checkStatuses(context));
  await logFailure(companyCode, () => tellDeliveryMen(context, run));
  await logFailure(companyCode, () => finishParcels(context));
  await logFailure(companyCode, () => sendTrackingLinks(context, run.bindings));
  await logFailure(companyCode, () => ringStatusBells(context, null));
  await logFailure(companyCode, () => ringLatePickupBells(context));
  await ringHighFeeBells(context, null);
}

async function startAgain({ companyId, companyCode }: BookingContext, { bindings, calls }: Run, { id: jobId, requestedBy, createdAt }: BookingJobRow, retryMinutes: number): Promise<void> {
  const asRequester = bookingContextFor(bindings, { companyId, companyCode, actor: requestedBy }, calls);
  if ('missing' in asRequester) return;
  if (Date.now() - createdAt.getTime() >= retryMinutes * 60_000) await finishOrGiveUp(asRequester, jobId, retryMinutes);
  else if (!(await sendToQueue(bindings, { companyId, companyCode, userId: requestedBy, jobId }))) await runBookingJob(asRequester, jobId, WhenBusy.TRY_LATER);
}

async function startLostJobs(context: BookingContext, run: Run): Promise<void> {
  const { inCompany, companyId, companyCode } = context;
  const { jobs, retryMinutes } = await inCompany(async (db) => ({ jobs: await findLostJobs(db, companyId), retryMinutes: (await findCompanySettings(db, companyId)).bookingRetryMinutes }));
  for (const job of shuffled(jobs)) await logFailure(companyCode, () => startAgain(context, run, job, retryMinutes));
}

/**
 * One run of the timer (D19): works on the courier's messages the queue lost, asks the courier for new statuses when it is time, finishes the bookings that stopped half way, and starts the jobs the queue lost again, until the company's time for that is over. It rings the bells that are still open, and sends the WhatsApps to the delivery man that were not sent (D18), and the tracking links to the customers (D21).
 * The order is a new one in every run, so work that uses up the calls each time never keeps the rest waiting for good.
 * A DO that someone is working on is left for the next run, and so is what this run has no calls to the ERP left for. What fails is logged and does not stop the rest.
 */
export async function runTimedCheck(bindings: TimedCheckBindings): Promise<void> {
  const run = { bindings, calls: new ErpCalls() };
  const work = bindings.COMPANIES.flatMap(({ id: companyId, code: companyCode }) => {
    const context = bookingContextFor(bindings, { companyId, companyCode, actor: SystemActor.CRON }, run.calls);
    if ('missing' in context) {
      console.error({ event: 'timed-check-not-set-up', company: companyCode, missing: context.missing });
      return [];
    }
    return [
      { companyCode, start: () => followParcels(context, run) },
      { companyCode, start: () => startLostJobs(context, run) },
    ];
  });
  for (const { companyCode, start } of shuffled(work)) await logFailure(companyCode, start);
}
