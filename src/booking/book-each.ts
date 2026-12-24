import { errorForLog } from '../routes/errors';
import { BookingStopped, bookParcels, type AnswerReadUntil, type BookingRequest } from './book-parcels';
import type { BookingResult } from './booking-result';
import type { BookingContext } from './context';

/** How far a booking came. `busy` names the DOs someone else is working on, and `failed` the ones that broke in this run. */
export interface BookingProgress {
  results: BookingResult[];
  busy: string[];
  failed: string[];
}

/**
 * Books the DOs together. When that fails they are tried one by one, so one bad DO never stops the others (D24).
 * It throws only when the database does not answer, because then every DO would fail. Why a DO failed is in the log.
 */
export async function bookEach(context: BookingContext, request: BookingRequest, answerReadUntil: AnswerReadUntil): Promise<BookingProgress> {
  const { parcels } = request;
  if (parcels.length === 0) return { results: [], busy: [], failed: [] };
  let unanswered = new Set<string>();
  try {
    return { ...(await bookParcels(context, request, answerReadUntil)), failed: [] };
  } catch (stopped) {
    const error = stopped instanceof BookingStopped ? stopped.cause : stopped;
    if (stopped instanceof BookingStopped) unanswered = new Set(stopped.unanswered);
    console.error({ event: 'booking-failed', company: context.companyCode, parcels: parcels.length, ...(error instanceof Error ? errorForLog(error) : { reason: String(error) }) });
    await context.inCompany(() => Promise.resolve());
  }
  if (parcels.length === 1) return { results: [], busy: [], failed: parcels.map(({ doId }) => doId) };
  const progress: BookingProgress = { results: [], busy: [], failed: [] };
  for (const parcel of parcels) {
    const { results, busy, failed } = await bookEach(context, { ...request, parcels: [parcel] }, answerReadUntil);
    progress.results.push(...results);
    progress.busy.push(...busy.filter((doId) => !unanswered.has(doId)));
    progress.failed.push(...failed, ...busy.filter((doId) => unanswered.has(doId)));
  }
  return progress;
}
