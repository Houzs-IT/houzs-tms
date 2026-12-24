import { errorForLog } from '../routes/errors';
import { BookingStopped, MOST_CALLS_FOR_ONE, bookParcels, type Answer, type BookingRequest } from './book-parcels';
import type { BookingContext } from './context';

/** The DOs a booking has no result for, and why. `busy` names the ones that someone else is working on, `failed` the ones that broke in this run. One that this run had no calls to the ERP left for is in neither, because nobody else will do it (D19). */
export interface NotBooked {
  busy: string[];
  failed: string[];
}

/**
 * Books the DOs together. When that fails they are tried one by one, so one bad DO never stops the others, and each is in the answer as soon as it is done (D24).
 * When this run cannot call the ERP often enough for one more DO, the DOs that are left wait for the next run (D19).
 * It throws only when the database does not answer, because then every DO would fail. Why a DO failed is in the log.
 */
export async function bookEach(context: BookingContext, request: BookingRequest, answer: Answer): Promise<NotBooked> {
  const { parcels } = request;
  if (parcels.length === 0) return { busy: [], failed: [] };
  if (!context.erp.hasRoomFor(MOST_CALLS_FOR_ONE)) return { busy: [], failed: [] };
  let unanswered = new Set<string>();
  try {
    return { busy: await bookParcels(context, request, answer), failed: [] };
  } catch (stopped) {
    const error = stopped instanceof BookingStopped ? stopped.cause : stopped;
    if (stopped instanceof BookingStopped) unanswered = new Set(stopped.unanswered);
    console.error({ event: 'booking-failed', company: context.companyCode, parcels: parcels.length, ...(error instanceof Error ? errorForLog(error) : { reason: String(error) }) });
    await context.inCompany(() => Promise.resolve());
  }
  if (parcels.length === 1) return { busy: [], failed: parcels.map(({ doId }) => doId) };
  const notBooked: NotBooked = { busy: [], failed: [] };
  for (const parcel of parcels) {
    const { busy, failed } = await bookEach(context, { ...request, parcels: [parcel] }, answer);
    notBooked.busy.push(...busy.filter((doId) => !unanswered.has(doId)));
    notBooked.failed.push(...failed, ...busy.filter((doId) => unanswered.has(doId)));
  }
  return notBooked;
}
