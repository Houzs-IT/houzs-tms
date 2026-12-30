import { SystemActor, bookingContextFor, type BookingBindings } from '../booking/context';
import { ErpCalls } from '../erp/calls';
import { errorForLog } from '../routes/errors';
import { workOnPush } from './work-on-push';

/** What goes in the queue: which message of the courier, and for which company. */
export interface StatusMessage {
  companyId: number;
  companyCode: string;
  pushId: string;
}

/** What the deploy workflow puts in the same queue when a deploy has finished, so the timer's work starts right away (D19). */
export interface DeployedMessage {
  isDeployed: true;
}

/** Whether a message says that a deploy has finished, and not that the courier sent something. */
export const isDeployedMessage = (message: StatusMessage | DeployedMessage): message is DeployedMessage => 'isDeployed' in message;

/** The queue that works on the courier's messages (D24). */
export interface StatusQueueBindings {
  STATUS_QUEUE: { send: (message: StatusMessage) => Promise<unknown> };
}

const STATUS_QUEUE_NAME = 'houzs-tms-status';

const forLog = (error: unknown) => (error instanceof Error ? errorForLog(error) : { reason: String(error) });

/** Whether this delivery comes from the queue of the courier's messages and finished deploys, on production or staging. */
export const isStatusBatch = (batch: MessageBatch): batch is MessageBatch<StatusMessage | DeployedMessage> => batch.queue.startsWith(STATUS_QUEUE_NAME);

/** Works on a message right away. False when it must be tried again. It never throws. */
export async function workOnMessage(bindings: BookingBindings, { companyId, companyCode, pushId }: StatusMessage, calls: ErpCalls): Promise<boolean> {
  try {
    const context = bookingContextFor(bindings, { companyId, companyCode, actor: SystemActor.WEBHOOK }, calls);
    if ('missing' in context) throw new Error(`a status needs a connection that is not set up: ${context.missing}`);
    return await workOnPush(context, pushId);
  } catch (error) {
    console.error({ event: 'push-failed', pushId, ...forLog(error) });
    return false;
  }
}

/** Puts a saved message in the queue. When the queue does not take it, it is worked on right away. */
export async function queueStatus(bindings: BookingBindings & StatusQueueBindings, message: StatusMessage): Promise<void> {
  try {
    await bindings.STATUS_QUEUE.send(message);
  } catch (error) {
    console.error({ event: 'status-queue-refused', pushId: message.pushId, ...forLog(error) });
    await workOnMessage(bindings, message, new ErpCalls());
  }
}
