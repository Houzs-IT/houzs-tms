import { saveFoundStatus } from '../booking/adopt';
import type { BookingContext } from '../booking/context';
import { FindBy, Outcome, isAnswer, type CourierCode, type FoundParcel } from '../courier/courier';
import { takeStatusCheck } from '../db/company-settings';
import { forgetOtherOutages, forgetOutage, saveNoAnswer } from '../db/courier-outages';
import { findOpenParcels, type OpenParcel } from '../db/courier-orders';
import { releaseTurns, takeTurns } from '../db/parcel-turns';
import { EventSource } from '../db/schema';
import { checkActualFees } from '../fees/fee-check';
import { errorForLog } from '../routes/errors';

async function save({ inCompany, companyId }: BookingContext, { doId, doStatus, courier }: OpenParcel, found: FoundParcel): Promise<void> {
  const holder = crypto.randomUUID();
  await inCompany(async (db) => {
    if ((await takeTurns(db, companyId, [doId], holder)).length === 0) return;
    await saveFoundStatus(db, companyId, { doId, doStatus, courier, found, source: EventSource.HOURLY_CHECK });
    await releaseTurns(db, companyId, [doId], holder);
  });
}

async function saveOrLog(context: BookingContext, parcel: OpenParcel, found: FoundParcel): Promise<void> {
  try {
    await save(context, parcel, found);
  } catch (error) {
    console.error({ event: 'status-not-saved', doId: parcel.doId, ...(error instanceof Error ? errorForLog(error) : { reason: String(error) }) });
  }
}

async function checkAt(context: BookingContext, code: CourierCode, parcels: OpenParcel[]): Promise<void> {
  const byNumber = new Map(parcels.map((parcel) => [parcel.trackingNo, parcel]));
  const answers = (await context.couriers.withCode(code)?.findOrders(FindBy.TRACKING_NO, [...byNumber.keys()])) ?? [];
  const hasAnswered = answers.some(({ result }) => isAnswer(result));
  await context.inCompany((db) => (hasAnswered ? forgetOutage : saveNoAnswer)(db, context.companyId, code));
  const failures = new Set<string>();
  for (const { id, result } of answers) {
    const parcel = byNumber.get(id);
    if (result.outcome === Outcome.FAILED) failures.add(result.failure.message);
    else if (result.value === null) failures.add('The courier has no order with this tracking number.');
    else if (parcel !== undefined) await saveOrLog(context, parcel, result.value);
  }
  if (failures.size > 0) console.error({ event: 'status-check-incomplete', company: context.companyCode, courier: code, reasons: [...failures] });
}

/**
 * Asks the couriers about every parcel that is not delivered or cancelled, when it is time (D19), and saves what they say. It makes up for messages that never came.
 * It remembers since when a courier answers about no parcel at all, because staff may then mark pickups themselves.
 * Then it asks for the fees that are still missing (spx-17).
 * What the ERP must hear about it is left for the rest of the timer's run. A DO that someone is working on is left for the next check, and so is one that cannot be saved.
 */
export async function checkStatuses(context: BookingContext): Promise<void> {
  const { inCompany, companyId } = context;
  if (!(await inCompany((db) => takeStatusCheck(db, companyId)))) return;
  const parcels = await inCompany((db) => findOpenParcels(db, companyId));
  const codes = new Set(parcels.map(({ courier }) => courier));
  await inCompany((db) => forgetOtherOutages(db, companyId, [...codes]));
  for (const code of codes) {
    await checkAt(
      context,
      code,
      parcels.filter(({ courier }) => courier === code),
    );
  }
  await checkActualFees(context);
}
