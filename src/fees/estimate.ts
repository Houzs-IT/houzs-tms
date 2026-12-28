import type { BookingContext } from '../booking/context';
import { NO_SENDER_DETAILS } from '../booking/order-from';
import { chunksOf } from '../chunks';
import { CourierErrorKind, Outcome, type Courier, type CourierPlace, type ParcelToPrice } from '../courier/courier';
import type { ParcelDetails } from '../db/courier-orders';
import { findCourierSettings } from '../db/courier-settings';

/** A parcel to price before it has a DO. */
export interface ParcelToEstimate {
  warehouseId: string;
  recipient: CourierPlace;
  details: ParcelDetails;
}

/** What the courier would charge for one parcel, or why nobody can say. One of the two is null. */
export interface FeeEstimate {
  feeSen: number | null;
  problem: string | null;
}

const PARCELS_AT_ONCE = 6;
const FAILURES_BEFORE_STOPPING = 6;

const without = (problem: string): FeeEstimate => ({ feeSen: null, problem });

/**
 * Asks the courier for the fee of each parcel, in the order given. It books nothing and saves nothing, and a parcel without an answer can still be booked (spx-17).
 * When the courier itself fails for six parcels and prices none in between, the parcels after them are not asked, so staff do not wait for each of them to time out.
 */
export async function estimateFees({ inCompany, companyId, companyCode }: BookingContext, courier: Courier, parcels: ParcelToEstimate[]): Promise<FeeEstimate[]> {
  const settings = new Map((await inCompany((db) => findCourierSettings(db, companyId))).map((row) => [row.warehouseId, row]));
  const estimates = parcels.map(() => without(`The sending warehouse ${NO_SENDER_DETAILS}`));
  const toPrice = parcels.flatMap(({ warehouseId, recipient, details }, index): ParcelToPrice[] => {
    const sender = settings.get(warehouseId);
    const { weightG, lengthMm, widthMm, heightMm, declaredValueSen } = details;
    return sender === undefined ? [] : [{ orderRef: String(index), sender: { address: sender.senderAddress, postcode: sender.senderPostcode }, recipient, weightG, lengthMm, widthMm, heightMm, declaredValueSen }];
  });
  const failures = new Set<string>();
  let downInARow: string[] = [];
  for (const group of chunksOf(toPrice, PARCELS_AT_ONCE)) {
    const lastFailure = downInARow.at(-1);
    if (lastFailure !== undefined && downInARow.length >= FAILURES_BEFORE_STOPPING) {
      for (const { orderRef } of group) estimates[Number(orderRef)] = without(lastFailure);
      continue;
    }
    const results = await courier.estimateFees(group);
    const down: string[] = [];
    for (const { id, result } of results) {
      estimates[Number(id)] = result.outcome === Outcome.OK ? { feeSen: result.value, problem: null } : without(result.failure.message);
      if (result.outcome === Outcome.FAILED && result.failure.kind === CourierErrorKind.SYSTEM) down.push(result.failure.message);
    }
    for (const message of down) failures.add(message);
    downInARow = results.some(({ result }) => result.outcome === Outcome.OK) ? [] : [...downInARow, ...down];
  }
  if (failures.size > 0) console.error({ event: 'fee-estimate-failed', company: companyCode, courier: courier.code, reasons: [...failures] });
  return estimates;
}
