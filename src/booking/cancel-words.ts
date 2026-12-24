import type { DeliveryOrderRow } from '../db/courier-orders';

/** What a DO shows after staff cancelled its courier order, until the ERP knows it too. */
export const CANCEL_NOT_IN_ERP = 'The courier order is cancelled, but the ERP is not updated yet. The TMS will try again by itself.';

/** What a DO shows from the moment staff press Cancel until the courier says yes or no. */
export const cancelNotSure = (courierName: string): string => `${courierName} has not confirmed the cancel yet. The TMS will try again by itself.`;

const START_OF_NOT_CANCELLED = 'This parcel was not cancelled.';

/** What staff read when the courier does not cancel the order. */
export const notCancelled = (why: string): string => `${START_OF_NOT_CANCELLED} ${why}`;

/** Whether the text on a DO says so. It stays there until staff know it (D19). */
export const isNotCancelled = (text: string | null): text is string => text?.startsWith(START_OF_NOT_CANCELLED) === true;

/** Whether staff asked to cancel and the courier has not answered yet. */
export const isCancelAsked = ({ cancelReason, cancelledAt }: DeliveryOrderRow): boolean => cancelReason !== null && cancelledAt === null;

/** Whether a cancel that staff asked for is not finished: the courier has not answered, or the ERP does not know it. */
export const isCancelOpen = (row: DeliveryOrderRow): boolean => isCancelAsked(row) || row.lastErrorMessage === CANCEL_NOT_IN_ERP;
