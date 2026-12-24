import { errorForLog } from '../routes/errors';
import { bookParcels, type BookingRequest, type TellBy } from './book-parcels';
import type { BookingResult } from './booking-result';
import type { BookingContext } from './context';

/** How far a booking came. `busy` names the DOs someone else is working on, and `failed` the ones that fail each time. */
export interface BookingProgress {
  results: BookingResult[];
  busy: string[];
  failed: string[];
}

/**
 * Books the DOs together. When that fails they are tried one by one, so one bad DO never stops the others (D24).
 * It throws only when the database does not answer, because then every DO would fail. Why a DO failed is in the log.
 */
export async function bookEach(context: BookingContext, request: BookingRequest, tellBy: TellBy): Promise<BookingProgress> {
  const { parcels } = request;
  if (parcels.length === 0) return { results: [], busy: [], failed: [] };
  try {
    return { ...(await bookParcels(context, request, tellBy)), failed: [] };
  } catch (error) {
    console.error({ event: 'booking-failed', company: context.companyCode, parcels: parcels.length, ...(error instanceof Error ? errorForLog(error) : { reason: String(error) }) });
    await context.inCompany(() => Promise.resolve());
  }
  if (parcels.length === 1) return { results: [], busy: [], failed: parcels.map(({ doId }) => doId) };
  const progress: BookingProgress = { results: [], busy: [], failed: [] };
  for (const parcel of parcels) {
    const { results, busy, failed } = await bookEach(context, { ...request, parcels: [parcel] }, tellBy);
    progress.results.push(...results);
    progress.busy.push(...busy);
    progress.failed.push(...failed);
  }
  return progress;
}
