import { isRecord } from '../courier/json';

/** Where the error counts live between runs. The session KV namespace carries them under the `health:errors:` prefix. */
export interface CounterStore {
  get(key: string, kind: 'json'): Promise<unknown>;
  put(key: string, value: string, options: { expirationTtl: number }): Promise<unknown>;
}

const HOUR_MS = 3_600_000;
const KEPT_FOR_SECONDS = 26 * 3_600;
const HOURS_REPORTED = 24;

const bucketKey = (time: Date) => `health:errors:${time.toISOString().slice(0, 13)}`;

const buffered = new Map<string, number>();
let isWatching = false;

/** Counts every structured `console.error` by its `event`, so the IT Hub shows `errors_24h`. The log line itself is untouched. */
export function watchErrors(): void {
  if (isWatching) return;
  isWatching = true;
  const logError: typeof console.error = console.error.bind(console);
  console.error = (...details: unknown[]) => {
    logError(...details);
    const [first] = details;
    if (isRecord(first) && typeof first['event'] === 'string') buffered.set(first['event'], (buffered.get(first['event']) ?? 0) + 1);
  };
}

function countsOf(value: unknown): Record<string, number> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === 'number'));
}

/** Adds what this isolate counted to the hour's bucket. Two isolates that write together can lose each other's counts: the figure is a gauge, not a ledger. */
export async function flushErrorCounts(store: CounterStore, time: Date): Promise<void> {
  if (buffered.size === 0) return;
  const taken = new Map(buffered);
  buffered.clear();
  const counts = countsOf(await store.get(bucketKey(time), 'json'));
  for (const [event, count] of taken) counts[event] = (counts[event] ?? 0) + count;
  await store.put(bucketKey(time), JSON.stringify(counts), { expirationTtl: KEPT_FOR_SECONDS });
}

/** The counts of the last 24 hours, by event. */
export async function readErrorCounts(store: CounterStore, time: Date): Promise<Record<string, number>> {
  const buckets = await Promise.all(
    Array.from({ length: HOURS_REPORTED + 1 }, (_, hoursBack) => store.get(bucketKey(new Date(time.getTime() - hoursBack * HOUR_MS)), 'json')),
  );
  const counts: Record<string, number> = {};
  for (const bucket of buckets) {
    for (const [event, count] of Object.entries(countsOf(bucket))) counts[event] = (counts[event] ?? 0) + count;
  }
  return counts;
}

/** The counter store of these bindings, when they carry one. */
export function counterStoreOf(bindings: unknown): CounterStore | null {
  if (!isRecord(bindings)) return null;
  const store = bindings['SESSION_CACHE'];
  return isRecord(store) && typeof store['get'] === 'function' && typeof store['put'] === 'function' ? (store as unknown as CounterStore) : null;
}

/** Flushes and swallows a store failure, so counting never breaks the work that logged the error. */
export async function flushQuietly(bindings: unknown): Promise<void> {
  const store = counterStoreOf(bindings);
  if (store !== null) await flushErrorCounts(store, new Date()).catch(() => undefined);
}

/** Writes this isolate's counts out once the answer is sent. Without an execution context the write runs on its own. */
export function flushAfterRequest(request: { env: unknown; executionCtx: { waitUntil(promise: Promise<unknown>): void } }): void {
  const store = counterStoreOf(request.env);
  if (store === null || buffered.size === 0) return;
  const flushing = flushErrorCounts(store, new Date()).catch(() => undefined);
  try {
    request.executionCtx.waitUntil(flushing);
  } catch {}
}
