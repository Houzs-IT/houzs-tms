import { MIN_SIGNING_KEY_LENGTH } from '../auth/middleware';
import type { TimedCheckBindings } from '../booking/timed-check';
import { hmacHex, hmacMatches } from '../courier/hmac';
import { isRecord } from '../courier/json';
import { errorForLog } from '../routes/errors';
import { WorkKind, workHere, type BackgroundWork } from './work';

/** `SELF` is the TMS itself, reached the way Cloudflare runs it beside the database. Without it the work is done where the queue or the timer happens to run. */
export interface BackgroundBindings extends TimedCheckBindings {
  SELF?: { fetch: typeof fetch } | undefined;
  SESSION_SIGNING_KEY: string | undefined;
}

/** Where the TMS takes the work of its own queues and timer. */
export const BACKGROUND_PATH = '/api/tms/background';
export const BACKGROUND_SIGNATURE_HEADER = 'x-tms-signature';
export const BACKGROUND_TIME_HEADER = 'x-tms-signed-at';

const SIGNED_FOR_MS = 60_000;
const NAMES: Record<WorkKind, string> = { [WorkKind.BOOKING]: 'booking', [WorkKind.STATUS]: 'status', [WorkKind.TIMED_CHECK]: 'timed-check' };

const signedText = (signedAt: string, body: string) => `tms-background\n${signedAt}\n${body}`;
const isUsable = (key: string | undefined): key is string => key !== undefined && key.length >= MIN_SIGNING_KEY_LENGTH;

/** Whether the TMS itself sent this, less than a minute ago. The address is public, so nothing else may start work there. */
export async function isFromTms(headers: Headers, body: string, key: string | undefined): Promise<boolean> {
  const signedAt = headers.get(BACKGROUND_TIME_HEADER) ?? '';
  if (!isUsable(key) || !(await hmacMatches(headers.get(BACKGROUND_SIGNATURE_HEADER) ?? '', signedText(signedAt, body), key))) return false;
  return Date.now() - Number(signedAt) <= SIGNED_FOR_MS;
}

async function askPlaced(self: { fetch: typeof fetch }, key: string | undefined, work: BackgroundWork): Promise<{ isFinished: boolean; placement: string | null }> {
  if (!isUsable(key)) throw new Error('SESSION_SIGNING_KEY is not set up');
  const body = JSON.stringify(work);
  const signedAt = String(Date.now());
  const headers = { 'Content-Type': 'application/json', [BACKGROUND_TIME_HEADER]: signedAt, [BACKGROUND_SIGNATURE_HEADER]: await hmacHex(signedText(signedAt, body), key) };
  const response = await self.fetch(`https://tms.internal${BACKGROUND_PATH}`, { method: 'POST', headers, body });
  const answer = response.ok ? await response.json<unknown>() : null;
  if (!isRecord(answer) || typeof answer['isFinished'] !== 'boolean') throw new Error(`the TMS beside the database answered ${String(response.status)}`);
  return { isFinished: answer['isFinished'], placement: response.headers.get('cf-placement') };
}

/** Does the work of a queue or the timer beside the database, and logs where it ran and how long it took (D22). It throws when the work could not be handed over. */
export async function doInBackground(bindings: BackgroundBindings, work: BackgroundWork): Promise<boolean> {
  const { SELF: self, SESSION_SIGNING_KEY: key } = bindings;
  if (self === undefined) return workHere(bindings, work);
  const startedAt = Date.now();
  try {
    const { isFinished, placement } = await askPlaced(self, key, work);
    console.log({ event: 'background-work', work: NAMES[work.kind], placement, ms: Date.now() - startedAt, isFinished });
    return isFinished;
  } catch (error) {
    const cause = error instanceof Error ? error : new Error(String(error));
    console.error({ event: 'background-work-not-handed-over', work: NAMES[work.kind], ms: Date.now() - startedAt, ...errorForLog(cause) });
    throw new Error(`the ${NAMES[work.kind]} work was not finished`, { cause });
  }
}

/** Takes one delivery of a queue. A message whose work is not finished, or could not be handed over, is delivered again. */
export async function handleMessages<T>(batch: MessageBatch<T>, bindings: BackgroundBindings, workOf: (message: Message<T>) => BackgroundWork): Promise<void> {
  for (const message of batch.messages) {
    const isFinished = await doInBackground(bindings, workOf(message)).catch(() => false);
    if (isFinished) message.ack();
    else message.retry();
  }
}
