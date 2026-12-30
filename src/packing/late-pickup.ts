import type { BookingContext } from '../booking/context';
import { COURIER_NAMES, shownCourier } from '../courier/company-couriers';
import { slotWords, timeWords } from '../courier/malaysia-time';
import { findLatePickupsToTell, markPickupBellRung, type LatePickup } from '../db/late-pickups';
import { shuffled } from '../shuffled';

function ring({ erp }: BookingContext, { doId, doNumber, soNumber, courier, packedAt, pickupSlotStart, pickupSlotEnd }: LatePickup): Promise<boolean> {
  const name = courier === null ? 'the courier' : COURIER_NAMES[shownCourier(courier)];
  const parcel = soNumber === null ? doNumber : `${doNumber} of ${soNumber}`;
  const packed = packedAt === null ? 'was packed' : `was packed on ${timeWords(packedAt)}`;
  const notCollected = `${name} has not said that it collected the parcel.`;
  const waiting = pickupSlotStart === null || pickupSlotEnd === null ? notCollected : `The pickup was booked for ${slotWords({ start: pickupSlotStart, end: pickupSlotEnd })}, but ${notCollected}`;
  return erp.alertCourierProblem(doId, {
    title: `Parcel ${doNumber}: not collected yet`,
    body: `Parcel ${parcel} ${packed}. ${waiting} Please check whether it is still in the warehouse, and ask ${name}.`,
    dedupeKey: `COURIER_PROBLEM:${doId}:PICKUP_LATE`,
  });
}

/** Rings the bell once for each packed parcel that the courier did not collect in time (D19). After a bell that did not ring, the rest wait for the next run, which has a new order. */
export async function ringLatePickupBells(context: BookingContext): Promise<void> {
  const { inCompany, companyId, erp } = context;
  for (const parcel of shuffled(await inCompany((db) => findLatePickupsToTell(db, companyId)))) {
    if (!erp.hasRoomFor(1) || !(await ring(context, parcel))) return;
    await inCompany((db) => markPickupBellRung(db, companyId, parcel.doId));
  }
}
