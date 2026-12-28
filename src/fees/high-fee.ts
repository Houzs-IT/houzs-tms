import type { BookingContext } from '../booking/context';
import { COURIER_NAMES, shownCourier } from '../courier/company-couriers';
import { findHighFeesToTell, markFeeBellRung, type HighFee } from '../db/fees';
import { shuffled } from '../shuffled';

/** Whether the courier charged over 20% more than it estimated. Exactly 20% is not over, and without an estimate nothing is compared (spx-17). */
export const isFeeHigh = ({ feeEstimateSen, feeActualSen }: { feeEstimateSen: number | null; feeActualSen: number | null }): boolean =>
  feeEstimateSen !== null && feeActualSen !== null && feeEstimateSen > 0 && feeActualSen * 5 > feeEstimateSen * 6;

const ringgit = (sen: number) => `RM ${(sen / 100).toFixed(2)}`;

function ring({ erp }: BookingContext, { doId, doNumber, soNumber, courier, estimateSen, actualSen }: HighFee): Promise<boolean> {
  const name = courier === null ? 'The courier' : COURIER_NAMES[shownCourier(courier)];
  const parcel = soNumber === null ? doNumber : `${doNumber} of ${soNumber}`;
  const percent = Math.floor(((actualSen - estimateSen) * 100) / estimateSen);
  return erp.alertCourierProblem(doId, {
    title: `Parcel ${doNumber}: fee over 20%`,
    body: `${name} charged ${ringgit(actualSen)} for parcel ${parcel}. The estimate was ${ringgit(estimateSen)}, so it is ${String(percent)}% more. Please check the weight and size with ${name}.`,
    dedupeKey: `COURIER_PROBLEM:${doId}:HIGH_FEE`,
  });
}

/** Rings the bell once for each DO whose fee is high. `doIds` is null for the whole company. After a bell that did not ring, the rest wait for the next run, which has a new order. */
export async function ringHighFeeBells(context: BookingContext, doIds: string[] | null): Promise<void> {
  const { inCompany, companyId, erp } = context;
  for (const fee of shuffled(await inCompany((db) => findHighFeesToTell(db, companyId, doIds)))) {
    if (!erp.hasRoomFor(1) || !(await ring(context, fee))) return;
    await inCompany((db) => markFeeBellRung(db, companyId, fee.doId));
  }
}
