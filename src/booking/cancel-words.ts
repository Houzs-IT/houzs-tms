import { timeWords } from '../courier/malaysia-time';
import type { DeliveryOrderRow } from '../db/courier-orders';

/** What a DO shows after staff cancelled its courier order, until the ERP knows it too. */
export const CANCEL_NOT_IN_ERP = 'The courier order is cancelled, but the ERP is not updated yet. The TMS will try again by itself.';

const START_OF_NOT_ACCEPTED = 'The courier order is cancelled, but the ERP did not accept that. ';

/** What a DO shows instead when the ERP says why it does not cancel the DO. */
export const cancelNotAccepted = (why: string): string => `${START_OF_NOT_ACCEPTED}${why}`;

/** Whether the text on a DO says so. It stays there until the ERP cancels the DO or gives another reason (D19). */
export const isCancelNotAccepted = (text: string | null): text is string => text?.startsWith(START_OF_NOT_ACCEPTED) === true;

/** What a DO shows from the moment staff press Cancel until the courier says yes or no. */
export const cancelNotSure = (courierName: string): string => `${courierName} has not confirmed the cancel yet. The TMS will try again by itself.`;

const HAS_PROBLEM = ' has a problem and cannot cancel this parcel yet. IT has been told. The TMS will try again by itself.';

/** What a DO shows instead once IT has the bell about an error of the courier. */
export const cancelHasProblem = (courierName: string): string => `${courierName}${HAS_PROBLEM}`;

/** Whether the text on a DO says that IT was told. It stays there until the courier answers, so IT hears that too (D19). */
export const isItToldOfCancel = (text: string | null): text is string => text?.endsWith(HAS_PROBLEM) === true;

const START_OF_NOT_CANCELLED = 'This parcel was not cancelled on ';

/** What staff read when the courier does not cancel the order. The time tells one press from another. */
export const notCancelled = (at: Date, why: string): string => `${START_OF_NOT_CANCELLED}${timeWords(at)}. ${why}`;

/** Whether the text on a DO says so. It stays there until staff know it (D19). */
export const isNotCancelled = (text: string | null): text is string => text?.startsWith(START_OF_NOT_CANCELLED) === true;

/** What a text on a DO says about a cancel that failed, and when that was. `rest` is what else it says, on the lines after it. */
export function readNotCancelled(text: string | null): { said: string; when: string; rest: string | null } | null {
  if (!isNotCancelled(text)) return null;
  const [said = '', ...others] = text.split('\n');
  const [when = ''] = said.slice(START_OF_NOT_CANCELLED.length).split('.');
  return { said, when, rest: others.length === 0 ? null : others.join('\n') };
}

/** What a text on a DO says besides that. */
export function withoutNotCancelled(text: string | null): string | null {
  const failedCancel = readNotCancelled(text);
  return failedCancel === null ? text : failedCancel.rest;
}

/** Whether staff asked to cancel and the courier has not answered yet. */
export const isCancelAsked = ({ cancelReason, cancelledAt }: DeliveryOrderRow): boolean => cancelReason !== null && cancelledAt === null;

/** Whether a cancel that staff asked for is not finished: the courier has not answered, or the ERP or IT does not know the answer, or the ERP does not accept it. */
export const isCancelOpen = (row: DeliveryOrderRow): boolean =>
  isCancelAsked(row) || row.lastErrorMessage === CANCEL_NOT_IN_ERP || isCancelNotAccepted(row.lastErrorMessage) || isItToldOfCancel(row.lastErrorMessage);
