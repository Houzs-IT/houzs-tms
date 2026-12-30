import { createExecutionContext, createMessageBatch, createScheduledController, getQueueResult } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_PATH, BACKGROUND_SIGNATURE_HEADER, BACKGROUND_TIME_HEADER } from '../../src/background/hand-over';
import type { BookingMessage } from '../../src/booking/jobs';
import worker, { app } from '../../src/index';
import type { DeployedMessage, StatusMessage } from '../../src/statuses/queue';

const JOB: BookingMessage = { companyId: 1, companyCode: 'HOUZS', userId: 7, jobId: '6f1c2a3e-0000-4000-8000-0000000000aa' };
const PUSH: StatusMessage = { companyId: 1, companyCode: 'HOUZS', pushId: '6f1c2a3e-0000-4000-8000-0000000000bb' };
const NOT_CONNECTED = { HYPERDRIVE: undefined, HOUZS_ERP: undefined, TMS_SERVICE_TOKEN: undefined, COMPANIES: [], BOOKING_QUEUE: { send: () => Promise.resolve() } };

function placedTms(answer: (request: Request) => Response | Promise<Response>) {
  const requests: Request[] = [];
  const fetchPlaced = (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request.clone());
    return Promise.resolve(answer(request));
  };
  return { requests, bindings: { ...env, ...NOT_CONNECTED, SELF: { fetch: fetchPlaced } } };
}

const finished = (isFinished: boolean) => () => Response.json({ isFinished }, { headers: { 'cf-placement': 'remote-SIN' } });

async function deliver(queue: string, id: string, body: BookingMessage | StatusMessage | DeployedMessage, bindings: Parameters<typeof worker.queue>[1]) {
  const batch = createMessageBatch<BookingMessage | StatusMessage | DeployedMessage>(queue, [{ id, timestamp: Date.now(), attempts: 1, body }]);
  await worker.queue(batch, bindings);
  return getQueueResult(batch, createExecutionContext());
}

const runTimer = (bindings: Parameters<typeof worker.scheduled>[1]) => worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: new Date() }), bindings);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('work of a queue or the timer (D22)', () => {
  it('is handed to the TMS beside the database, with the message as it came', async () => {
    const { requests, bindings } = placedTms(finished(true));
    await deliver('houzs-tms-booking-staging', JOB.jobId, JOB, bindings);
    await deliver('houzs-tms-status-staging', PUSH.pushId, PUSH, bindings);
    await runTimer(bindings);
    expect(requests.map(({ method, url }) => [method, new URL(url).pathname])).toEqual(Array.from({ length: 3 }, () => ['POST', BACKGROUND_PATH]));
    expect(await Promise.all(requests.map((request) => request.json()))).toEqual([{ kind: 'BOOKING', message: JOB, delivery: 1 }, { kind: 'STATUS', message: PUSH }, { kind: 'TIMED_CHECK' }]);
  });

  it('takes a message out of the queue only when its work is finished', async () => {
    const done = await deliver('houzs-tms-booking', JOB.jobId, JOB, placedTms(finished(true)).bindings);
    expect(done.explicitAcks).toEqual([JOB.jobId]);
    const notDone = await deliver('houzs-tms-booking', JOB.jobId, JOB, placedTms(finished(false)).bindings);
    expect(notDone.retryMessages).toMatchObject([{ msgId: JOB.jobId }]);
  });

  it.each([
    ['answers with an error', () => Response.json({ error: 'server_error' }, { status: 500 })],
    ['gives an answer nobody can read', () => new Response('<html>')],
    ['cannot be reached', () => Promise.reject(new Error('no such service'))],
  ])('is delivered again when the TMS beside the database %s', async (_case, answer) => {
    vi.spyOn(console, 'error').mockReturnValue();
    const { retryMessages, explicitAcks } = await deliver('houzs-tms-status', PUSH.pushId, PUSH, placedTms(answer).bindings);
    expect(retryMessages).toMatchObject([{ msgId: PUSH.pushId }]);
    expect(explicitAcks).toEqual([]);
  });

  it('is a run of the timer when a deploy has just finished, and that run is tried again until it is finished (D19)', async () => {
    vi.spyOn(console, 'error').mockReturnValue();
    const { requests, bindings } = placedTms(finished(true));
    expect((await deliver('houzs-tms-status-staging', 'deploy', { isDeployed: true }, bindings)).explicitAcks).toEqual(['deploy']);
    expect(await Promise.all(requests.map((request) => request.json()))).toEqual([{ kind: 'TIMED_CHECK' }]);
    const failed = placedTms(() => new Response(null, { status: 500 }));
    expect((await deliver('houzs-tms-status-staging', 'deploy', { isDeployed: true }, failed.bindings)).retryMessages).toMatchObject([{ msgId: 'deploy' }]);
  });

  it('makes a run of the timer fail when it cannot be handed over, so Cloudflare shows it as failed', async () => {
    vi.spyOn(console, 'error').mockReturnValue();
    await expect(runTimer(placedTms(() => new Response(null, { status: 500 })).bindings)).rejects.toThrow('timed-check');
  });

  it('is logged with the place it ran and how long it took', async () => {
    const log = vi.spyOn(console, 'log').mockReturnValue();
    await deliver('houzs-tms-booking', JOB.jobId, JOB, placedTms(finished(true)).bindings);
    expect(log).toHaveBeenCalledWith({ event: 'background-work', work: 'booking', placement: 'remote-SIN', ms: expect.any(Number) as number, isFinished: true });
  });
});

describe('POST /api/tms/background', () => {
  async function signedRequest() {
    const { requests, bindings } = placedTms(finished(true));
    await runTimer(bindings);
    const [request] = requests;
    if (request === undefined) throw new Error('nothing was handed over');
    return { headers: new Headers(request.headers), body: await request.text() };
  }
  const send = ({ headers, body }: { headers: Headers; body: string }, bindings: object) => app.request(BACKGROUND_PATH, { method: 'POST', headers, body }, { ...env, ...NOT_CONNECTED, ...bindings });

  it('does the work that the TMS signed', async () => {
    const response = await send(await signedRequest(), {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ isFinished: true });
  });

  it.each([
    ['without a signature', { [BACKGROUND_SIGNATURE_HEADER]: '' }, null],
    ['without a time', { [BACKGROUND_TIME_HEADER]: '' }, null],
    ['with another time than the one signed', { [BACKGROUND_TIME_HEADER]: '4000000000000' }, null],
    ['with another body than the one signed', {}, JSON.stringify({ kind: 'BOOKING', message: JOB, delivery: 1 })],
  ])('refuses a request %s', async (_case, changed, otherBody) => {
    const { headers, body } = await signedRequest();
    const response = await send({ headers: new Headers({ ...Object.fromEntries(headers), ...changed }), body: otherBody ?? body }, {});
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'bad_signature' });
  });

  it('refuses a request that was signed more than a minute ago', async () => {
    const request = await signedRequest();
    vi.spyOn(Date, 'now').mockReturnValue(Number(request.headers.get(BACKGROUND_TIME_HEADER)) + 60_001);
    expect((await send(request, {})).status).toBe(401);
  });

  it.each([undefined, '', 'too-short'])('refuses everything while the signing key is %j', async (SESSION_SIGNING_KEY) => {
    expect((await send(await signedRequest(), { SESSION_SIGNING_KEY })).status).toBe(401);
  });
});
