import { errorForLog } from '../routes/errors';
import { gatherReport, type HealthCheckBindings } from './checks';
import { counterStoreOf, flushErrorCounts, readErrorCounts, type CounterStore } from './error-counts';
import type { HealthReport } from './report';

/** The IT Hub's address and this system's key. While either is not set, no report is sent: that is the off switch. */
export interface HubBindings {
  IT_HUB_URL?: string | undefined;
  IT_HUB_API_KEY?: string | undefined;
}

/** What one health tick needs. */
export interface HealthBindings extends HealthCheckBindings, HubBindings {
  SESSION_CACHE?: CounterStore | undefined;
}

const SEND_TIMEOUT_MS = 10_000;
const HEALTH_PATH = '/api/v1/sys/health';

const isSet = (value: string | undefined): value is string => value !== undefined && value !== '';

const asError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));

/** Sends the report to the IT Hub. False when the hub is off or did not take it. It never throws, and never logs the key. */
export async function sendToHub(bindings: HubBindings, report: HealthReport): Promise<boolean> {
  const { IT_HUB_URL: address, IT_HUB_API_KEY: key } = bindings;
  if (!isSet(address) || !isSet(key)) {
    console.log({ event: 'health-report-off', reason: 'IT_HUB_URL or IT_HUB_API_KEY is not set' });
    return false;
  }
  try {
    const response = await fetch(new URL(HEALTH_PATH, address), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(report),
      redirect: 'manual',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!response.ok) console.error({ event: 'health-report-refused', status: response.status });
    return response.ok;
  } catch (error) {
    console.error({ event: 'health-report-not-sent', ...errorForLog(asError(error)) });
    return false;
  }
}

/** One tick of the timer: flushes this isolate's error counts, gathers the report, and sends it. It never throws, so the timer's real work is untouched. */
export async function reportHealth(bindings: HealthBindings): Promise<void> {
  try {
    if (!isSet(bindings.IT_HUB_URL) || !isSet(bindings.IT_HUB_API_KEY)) {
      console.log({ event: 'health-report-off', reason: 'IT_HUB_URL or IT_HUB_API_KEY is not set' });
      return;
    }
    const store = counterStoreOf(bindings);
    if (store !== null) await flushErrorCounts(store, new Date());
    const errorCounts = store === null ? null : await readErrorCounts(store, new Date());
    await sendToHub(bindings, await gatherReport(bindings, new Date(), errorCounts));
  } catch (error) {
    console.error({ event: 'health-report-failed', ...errorForLog(asError(error)) });
  }
}
