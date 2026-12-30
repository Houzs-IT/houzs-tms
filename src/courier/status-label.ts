import { CourierCode, CourierStatus, ProblemStatus, type StatusMeaning } from './courier';
import { FAKE_STATUSES } from './fake/statuses';
import { SPX_STATUSES } from './spx/statuses';

const STATUSES_OF: Record<CourierCode, ReadonlyMap<string, StatusMeaning>> = {
  [CourierCode.FAKE]: FAKE_STATUSES,
  [CourierCode.SPX]: SPX_STATUSES,
};

const OUR_LABELS: Record<CourierStatus, string> = {
  [CourierStatus.BOOKED]: 'Pending Pickup',
  [CourierStatus.PACKED]: 'Packed',
  [CourierStatus.IN_TRANSIT]: 'In Transit',
  [CourierStatus.DELIVERING]: 'Delivering',
  [CourierStatus.DELIVERED]: 'Delivered',
  [CourierStatus.PROBLEM]: 'Problem',
  [CourierStatus.CANCELLED]: 'Cancelled',
};

const CUSTOMER_LABELS: Record<CourierStatus, string> = {
  [CourierStatus.BOOKED]: 'Preparing',
  [CourierStatus.PACKED]: 'Packed',
  [CourierStatus.IN_TRANSIT]: 'On the way',
  [CourierStatus.DELIVERING]: 'Out for delivery',
  [CourierStatus.DELIVERED]: 'Delivered',
  [CourierStatus.PROBLEM]: 'Delivery delayed. Our staff will contact you.',
  [CourierStatus.CANCELLED]: 'Cancelled',
};

/** The words a customer sees. They never say what went wrong with a parcel (owner, 2026-12-28). */
export const customerLabel = (status: CourierStatus): string => CUSTOMER_LABELS[status];

/** Each courier with its own codes for this problem. */
export function codesOfProblem(problem: ProblemStatus): { courier: CourierCode; statusCodes: string[] }[] {
  return Object.values(CourierCode).map((courier) => ({
    courier,
    statusCodes: [...STATUSES_OF[courier]].filter(([, meaning]) => meaning.status === CourierStatus.PROBLEM && meaning.problem === problem).map(([code]) => code),
  }));
}

/** The statuses of a parcel that left the warehouse with the courier. A problem is not among them, because a failed pickup is one too. */
export const COLLECTED_STATUSES: ReadonlySet<CourierStatus> = new Set([CourierStatus.IN_TRANSIT, CourierStatus.DELIVERING, CourierStatus.DELIVERED]);

/** Whether a parcel with this status has left the warehouse with the courier. A problem counts, unless it is a failed pickup. */
export function isCollected(courier: CourierCode, status: CourierStatus | null, statusCode: string | null): boolean {
  if (status === null) return false;
  if (status !== CourierStatus.PROBLEM) return COLLECTED_STATUSES.has(status);
  const meaning = statusCode === null ? undefined : STATUSES_OF[courier].get(statusCode);
  return meaning?.status === CourierStatus.PROBLEM && meaning.problem !== ProblemStatus.PICKUP_FAILED;
}

/** When a parcel got the status it shows. PACKED is ours, so its time is that of our AWB scan; `courierStatusAt` keeps the courier's own time (D5). */
export const statusTime = ({ courierStatus, courierStatusAt, packedAt }: { courierStatus: CourierStatus | null; courierStatusAt: Date | null; packedAt: Date | null }): Date | null =>
  courierStatus === CourierStatus.PACKED ? packedAt : courierStatusAt;

/** The words staff see for a parcel. The courier's own words, unless its code is unknown or means another status than ours, as after our AWB scan. */
export function statusLabel(courier: CourierCode | null, status: CourierStatus, statusCode: string | null): string {
  const meaning = courier === null || statusCode === null ? undefined : STATUSES_OF[courier].get(statusCode);
  return meaning?.status === status ? meaning.label : OUR_LABELS[status];
}
