import { CourierStatus, ProblemStatus, type StatusMeaning } from '../courier';

/** The fake courier's own status codes. They differ from SPX's on purpose, so code that relies on SPX numbers fails in tests. */
export enum FakeStatusCode {
  PENDING_PICKUP = 'PENDING_PICKUP',
  PICKED_UP = 'PICKED_UP',
  OUT_FOR_DELIVERY = 'OUT_FOR_DELIVERY',
  DELIVERED = 'DELIVERED',
  PICKUP_FAILED = 'PICKUP_FAILED',
  ON_HOLD = 'ON_HOLD',
  DAMAGED = 'DAMAGED',
  LOST = 'LOST',
  RETURNING = 'RETURNING',
  RETURN_FAILED = 'RETURN_FAILED',
  RETURNED = 'RETURNED',
  CANCELLED = 'CANCELLED',
}

/** What each fake status code means (D5). */
export const FAKE_STATUSES: ReadonlyMap<string, StatusMeaning> = new Map<string, StatusMeaning>([
  [FakeStatusCode.PENDING_PICKUP, { status: CourierStatus.BOOKED, label: 'Pending Pickup' }],
  [FakeStatusCode.PICKED_UP, { status: CourierStatus.IN_TRANSIT, label: 'In Transit' }],
  [FakeStatusCode.OUT_FOR_DELIVERY, { status: CourierStatus.DELIVERING, label: 'Delivering' }],
  [FakeStatusCode.DELIVERED, { status: CourierStatus.DELIVERED, label: 'Delivered' }],
  [FakeStatusCode.PICKUP_FAILED, { status: CourierStatus.PROBLEM, problem: ProblemStatus.PICKUP_FAILED, label: 'Pickup Failed' }],
  [FakeStatusCode.ON_HOLD, { status: CourierStatus.PROBLEM, problem: ProblemStatus.ON_HOLD, label: 'On Hold' }],
  [FakeStatusCode.DAMAGED, { status: CourierStatus.PROBLEM, problem: ProblemStatus.DAMAGED, label: 'Damaged' }],
  [FakeStatusCode.LOST, { status: CourierStatus.PROBLEM, problem: ProblemStatus.LOST, label: 'Lost' }],
  [FakeStatusCode.RETURNING, { status: CourierStatus.PROBLEM, problem: ProblemStatus.RETURNING, label: 'Returning' }],
  [FakeStatusCode.RETURN_FAILED, { status: CourierStatus.PROBLEM, problem: ProblemStatus.RETURN_FAILED, label: 'Return Failed' }],
  [FakeStatusCode.RETURNED, { status: CourierStatus.PROBLEM, problem: ProblemStatus.RETURNED, label: 'Returned' }],
  [FakeStatusCode.CANCELLED, { status: CourierStatus.CANCELLED, label: 'Cancelled' }],
]);
