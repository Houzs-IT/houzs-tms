import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportHealth, sendToHub } from '../../src/health/hub';
import { buildReport } from '../../src/health/report';

const NO_DATABASE = { HYPERDRIVE: undefined, COMPANIES: [] };
const TEST_KEY = 'hub-test-only-key-not-a-secret';

function heldHub() {
  const requests: Request[] = [];
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return Promise.resolve(Response.json({ ok: true }));
  });
  return requests;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the health report to the IT Hub', () => {
  it('logs one line and sends nothing while the key is not set', async () => {
    const log = vi.spyOn(console, 'log').mockReturnValue();
    const requests = heldHub();
    await reportHealth({ ...NO_DATABASE, IT_HUB_URL: 'https://hub.test', IT_HUB_API_KEY: undefined });
    expect(requests).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith({ event: 'health-report-off', reason: 'IT_HUB_URL or IT_HUB_API_KEY is not set' });
  });

  it('POSTs the report to the hub with the bearer key', async () => {
    const requests = heldHub();
    const report = buildReport({ time: new Date('2027-01-03T01:00:00Z'), db: { ok: true, latency_ms: 9 }, counts: { lost_jobs: 0 }, checks: [] });
    expect(await sendToHub({ IT_HUB_URL: 'https://hub.test', IT_HUB_API_KEY: TEST_KEY }, report)).toBe(true);
    const [request] = requests;
    expect(request?.url).toBe('https://hub.test/api/v1/sys/health');
    expect(request?.method).toBe('POST');
    expect(request?.headers.get('Authorization')).toBe(`Bearer ${TEST_KEY}`);
    expect(await request?.json()).toEqual({ ok: true, time: '2027-01-03T01:00:00.000Z', db: { ok: true, latency_ms: 9 }, counts: { lost_jobs: 0 }, checks: [], problems: [] });
  });

  it('reports the missing production database honestly, and still sends', async () => {
    const requests = heldHub();
    await reportHealth({ ...env, ...NO_DATABASE, IT_HUB_URL: 'https://hub.test', IT_HUB_API_KEY: TEST_KEY });
    expect(await requests[0]?.json()).toMatchObject({
      ok: false,
      db: { ok: false, latency_ms: null },
      counts: {},
      problems: ['Database: Production database not wired up yet'],
    });
  });

  it('never throws when the hub cannot be reached', async () => {
    vi.spyOn(console, 'error').mockReturnValue();
    vi.stubGlobal('fetch', () => Promise.reject(new Error('no route to hub')));
    await expect(reportHealth({ ...env, ...NO_DATABASE, IT_HUB_URL: 'https://hub.test', IT_HUB_API_KEY: TEST_KEY })).resolves.toBeUndefined();
  });
});
