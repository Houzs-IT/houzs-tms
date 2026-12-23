import { CourierStatus, ProblemStatus, type StatusMeaning } from '../courier';

/** SPX's order status codes. */
export enum SpxStatusCode {
  PENDING_PICKUP = '1001',
  IN_TRANSIT = '2001',
  DELIVERING = '2006',
  ON_HOLD = '3001',
  DELIVERED = '4001',
  PICKUP_FAILED = '5001',
  DAMAGED = '5002',
  LOST = '5003',
  RETURNING = '6001',
  RETURN_FAILED = '6002',
  RETURNED = '6003',
  CANCELLED = '7001',
}

/** The codes of a parcel SPX has not picked up, so there is no fee yet. */
export const SPX_CODES_BEFORE_PICKUP: ReadonlySet<string | undefined> = new Set<string>([
  SpxStatusCode.PENDING_PICKUP,
  SpxStatusCode.PICKUP_FAILED,
  SpxStatusCode.CANCELLED,
]);

/** What each SPX status code means (D5). */
export const SPX_STATUSES: ReadonlyMap<string, StatusMeaning> = new Map<string, StatusMeaning>([
  [SpxStatusCode.PENDING_PICKUP, { status: CourierStatus.BOOKED, label: 'Pending Pickup' }],
  [SpxStatusCode.IN_TRANSIT, { status: CourierStatus.IN_TRANSIT, label: 'In Transit' }],
  [SpxStatusCode.DELIVERING, { status: CourierStatus.DELIVERING, label: 'Delivering' }],
  [SpxStatusCode.ON_HOLD, { status: CourierStatus.PROBLEM, problem: ProblemStatus.ON_HOLD, label: 'On Hold' }],
  [SpxStatusCode.DELIVERED, { status: CourierStatus.DELIVERED, label: 'Delivered' }],
  [SpxStatusCode.PICKUP_FAILED, { status: CourierStatus.PROBLEM, problem: ProblemStatus.PICKUP_FAILED, label: 'Pickup Failed' }],
  [SpxStatusCode.DAMAGED, { status: CourierStatus.PROBLEM, problem: ProblemStatus.DAMAGED, label: 'Damaged' }],
  [SpxStatusCode.LOST, { status: CourierStatus.PROBLEM, problem: ProblemStatus.LOST, label: 'Lost' }],
  [SpxStatusCode.RETURNING, { status: CourierStatus.PROBLEM, problem: ProblemStatus.RETURNING, label: 'Returning' }],
  [SpxStatusCode.RETURN_FAILED, { status: CourierStatus.PROBLEM, problem: ProblemStatus.RETURN_FAILED, label: 'Return Failed' }],
  [SpxStatusCode.RETURNED, { status: CourierStatus.PROBLEM, problem: ProblemStatus.RETURNED, label: 'Returned' }],
  [SpxStatusCode.CANCELLED, { status: CourierStatus.CANCELLED, label: 'Cancelled' }],
]);
