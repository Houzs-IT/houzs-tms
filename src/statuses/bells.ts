import type { BookingContext } from '../booking/context';
import { COURIER_NAMES, shownCourier } from '../courier/company-couriers';
import { timeWords } from '../courier/malaysia-time';
import { statusLabel } from '../courier/status-label';
import { findStatusesToTell, markEventsNotified, type StatusToTell } from '../db/status-events';
import { shuffled } from '../shuffled';

function ring({ erp, companyId }: BookingContext, told: StatusToTell): Promise<boolean> {
  const { doId, doNumber, soNumber, courier, status, statusCode, occurredAt } = told;
  const name = COURIER_NAMES[shownCourier(courier)];
  const parcel = soNumber === null ? doNumber : `${doNumber} of ${soNumber}`;
  if (status === null) {
    return erp.alertUnknownStatus(doId, {
      title: `${name} sent a status the TMS does not know: ${statusCode}`,
      body: `${name} gave parcel ${parcel} the status ${statusCode} on ${timeWords(occurredAt)}. The parcel keeps its last known status. Please add the code to the TMS.`,
      dedupeKey: `UNKNOWN_STATUS_CODE:${String(companyId)}:${shownCourier(courier)}:${statusCode}`,
    });
  }
  const label = statusLabel(courier, status, statusCode);
  return erp.alertCourierProblem(doId, {
    title: `Parcel ${doNumber}: ${label}`,
    body: `${name} says parcel ${parcel} is "${label}" since ${timeWords(occurredAt)}. Please check it with ${name}.`,
    dedupeKey: `COURIER_PROBLEM:${doId}:${statusCode}`,
  });
}

const bellOf = ({ status, doId, courier, statusCode }: StatusToTell) => (status === null ? `${courier}:${statusCode}` : `${doId}:${statusCode}`);

/**
 * Rings the bell for each problem, once for each DO and code, and tells IT once about a code nobody knows (D5). `doIds` is null for the whole company.
 * A bell that did not ring stays for the next run. After one that failed, no other of its kind is tried in this run, because it would fail too. The order is a new one each time, so a bell the ERP always refuses never keeps the rest waiting for good.
 */
export async function ringStatusBells(context: BookingContext, doIds: string[] | null): Promise<void> {
  const { inCompany, companyId, erp } = context;
  const failedKinds = new Set<boolean>();
  const bells = Map.groupBy(await inCompany((db) => findStatusesToTell(db, companyId, doIds)), bellOf);
  for (const statuses of shuffled([...bells.values()])) {
    const unheard = statuses.find(({ isHeard }) => !isHeard);
    if (unheard !== undefined) {
      const isUnknown = unheard.status === null;
      if (failedKinds.has(isUnknown) || !erp.hasRoomFor(1)) continue;
      if (!(await ring(context, unheard))) {
        failedKinds.add(isUnknown);
        continue;
      }
    }
    await inCompany((db) =>
      markEventsNotified(
        db,
        companyId,
        statuses.map(({ id }) => id),
      ),
    );
  }
}
