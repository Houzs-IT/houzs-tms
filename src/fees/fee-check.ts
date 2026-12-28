import type { BookingContext } from '../booking/context';
import { Outcome, type CourierCode } from '../courier/courier';
import { findParcelsWithoutFee, saveFirstAsked, saveFoundFee, type ParcelWithoutFee } from '../db/fees';

async function checkAt({ couriers, inCompany, companyId, companyCode }: BookingContext, code: CourierCode, parcels: ParcelWithoutFee[]): Promise<void> {
  const courier = couriers.withCode(code);
  if (courier === null) return;
  await inCompany((db) =>
    saveFirstAsked(
      db,
      companyId,
      parcels.map(({ doId }) => doId),
    ),
  );
  const doIdOf = new Map(parcels.map(({ trackingNo, doId }) => [trackingNo, doId]));
  const failures = new Set<string>();
  for (const { id, result } of await courier.actualFees([...doIdOf.keys()])) {
    const doId = doIdOf.get(id);
    if (result.outcome === Outcome.FAILED) failures.add(result.failure.message);
    else if (result.value !== null && doId !== undefined) {
      const fee = result.value;
      await inCompany((db) => saveFoundFee(db, companyId, doId, fee));
    }
  }
  if (failures.size > 0) console.error({ event: 'fee-check-incomplete', company: companyCode, courier: code, reasons: [...failures] });
}

/** Asks the couriers what they charged for the collected parcels that have no fee yet, delivered ones too. It makes up for messages that never came, and stops 30 days after the first time it asked (spx-17). */
export async function checkActualFees(context: BookingContext): Promise<void> {
  const { inCompany, companyId } = context;
  const parcels = await inCompany((db) => findParcelsWithoutFee(db, companyId));
  for (const code of new Set(parcels.map(({ courier }) => courier))) {
    await checkAt(
      context,
      code,
      parcels.filter(({ courier }) => courier === code),
    );
  }
}
