import { withEgressCaller } from '@houzs-it/egress-tracking';
import { workOnBooking, type BookingMessage } from '../booking/jobs';
import { runTimedCheck, type TimedCheckBindings } from '../booking/timed-check';
import { ErpCalls } from '../erp/calls';
import { workOnMessage, type StatusMessage } from '../statuses/queue';

/** What the TMS does while nobody waits for the answer. */
export enum WorkKind {
  BOOKING = 'BOOKING',
  STATUS = 'STATUS',
  TIMED_CHECK = 'TIMED_CHECK',
}

/** One message of a queue, or one run of the timer. `delivery` counts how often the queue has given this message. */
export type BackgroundWork = { kind: WorkKind.BOOKING; message: BookingMessage; delivery: number } | { kind: WorkKind.STATUS; message: StatusMessage } | { kind: WorkKind.TIMED_CHECK };

/** Does the work in this run of the Worker, with all the calls to the ERP that one run may make (D19). False when it must be tried again. */
export function workHere(bindings: TimedCheckBindings, work: BackgroundWork): Promise<boolean> {
  switch (work.kind) {
    case WorkKind.BOOKING:
      return withEgressCaller('queue booking', () => workOnBooking(bindings, work, new ErpCalls()));
    case WorkKind.STATUS:
      return withEgressCaller('queue status', () => workOnMessage(bindings, work.message, new ErpCalls()));
    case WorkKind.TIMED_CHECK:
      return withEgressCaller('cron timed-check', async () => {
        await runTimedCheck(bindings);
        return true;
      });
  }
}
