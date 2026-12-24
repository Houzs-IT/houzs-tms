import type { ShownCourier } from '../courier/company-couriers';
import type { CourierErrorKind } from '../courier/courier';
import type { ParcelDetails } from '../db/courier-orders';

/** How booking one DO ended, as `contracts/tms.openapi.json` explains it. */
export enum BookingOutcome {
  BOOKED = 'BOOKED',
  FAILED = 'FAILED',
  NOT_CONFIRMED = 'NOT_CONFIRMED',
  ERP_PENDING = 'ERP_PENDING',
  CANCELLED = 'CANCELLED',
}

/** The result of one DO. `error` is null only when it is booked. `note` is something staff should know although nothing is wrong. */
export interface BookingResult {
  doId: string;
  doNumber: string | null;
  result: BookingOutcome;
  trackingNo: string | null;
  feeEstimateSen: number | null;
  error: { kind: CourierErrorKind; message: string } | null;
  note: string | null;
}

/** The answer for a DO that someone else is working on. The booking that gives it leaves the DO to the other one (D24). */
export const BEING_BOOKED = 'This parcel is being booked right now. Please check again in a moment.';

/** The answer for a DO that staff booked again after this booking. The booking that gives it leaves the DO to a later one (D19). */
export const BOOKED_AGAIN = 'This parcel was booked again after this. Please check the later booking.';

/** What a booking job was asked to do, as it is stored. It holds no customer data. */
export interface BookingJobRequest {
  companyCode: string;
  courier: ShownCourier | null;
  pickupSlot: { start: string; end: string } | null;
  parcels: { doId: string; details: ParcelDetails | null }[];
}
