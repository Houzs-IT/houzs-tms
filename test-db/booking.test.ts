import { createExecutionContext, createMessageBatch, getQueueResult } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import postgres, { type JSONValue } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import spec from '../contracts/tms.openapi.json';
import type { BookingMessage } from '../src/booking/jobs';
import { CourierErrorKind, CourierStatus, Outcome, type CourierFailure } from '../src/courier/courier';
import { FakeCourier, FakePostcode } from '../src/courier/fake/fake-courier';
import { inCompany } from '../src/db/client';
import { releaseTurns } from '../src/db/parcel-turns';
import worker, { app } from '../src/index';
import { COMPANY_2990, HOUZS, LOGIN_TOKEN, operationsClaims, signedPass } from '../test/auth/passes';
import { CONTRACT_DRAFTS, fakeErp } from '../test/erp/fake-erp';

const { TEST_OWNER_DATABASE, HYPERDRIVE } = env as unknown as { TEST_OWNER_DATABASE: string; HYPERDRIVE: { connectionString: string } };
const owner = postgres(TEST_OWNER_DATABASE, { max: 1, prepare: false, fetch_types: false });

const STAGING = { ACTIVE_COURIERS: { HOUZS: ['SPX'] }, SIMULATED_COURIERS: ['SPX'] };
const KL = '8a2b4c6d-0000-4000-8000-000000000003';
const DO_1 = '6f1c2a3e-0000-4000-8000-000000000001';
const DO_2 = '6f1c2a3e-0000-4000-8000-000000000002';
const DO_3 = '6f1c2a3e-0000-4000-8000-000000000003';
const KEY = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const DETAILS = { returnWarehouseId: KL, weightG: 1500, lengthMm: 300, widthMm: 200, heightMm: 100, declaredValueSen: 11800 };
const NOT_YET = 'SPX has not confirmed this order yet. The TMS will check again by itself.';
const BEING_BOOKED = 'This parcel is being booked right now. Please check again in a moment.';

const problem = (status: number, error: string, message: string) => Response.json({ error, message }, { status });
const noAnswer = () => problem(500, 'load_failed', 'x');

interface ErpRules {
  lines: ((doIds: string[]) => Response) | null;
  confirm: ((doIds: string[]) => Response | null | Promise<Response>) | null;
  cancel: (() => Response | null) | null;
  shipped: (() => Response | null | Promise<null>) | null;
  drafts: (() => Response) | null;
  cannotShip: string | null;
}

const NO_RULES: ErpRules = { lines: null, confirm: null, cancel: null, shipped: null, drafts: null, cannotShip: null };

function erpWith(rules: Partial<ErpRules>) {
  const calls: { path: string; body: unknown; key: string | null }[] = [];
  const current = { ...NO_RULES, ...rules };
  const erp = fakeErp(async (request) => {
    const url = new URL(request.url);
    const path = url.pathname.replace('/internal/tms', '');
    const body = request.method === 'POST' ? await request.json<Record<string, unknown>>() : null;
    calls.push({ path, body, key: request.headers.get('Idempotency-Key') });
    if (path === '/delivery-orders/lines') {
      const doIds = (url.searchParams.get('ids') ?? '').split(',');
      const cannotShip = current.cannotShip === null ? null : { error: 'over_remaining', message: current.cannotShip };
      const lines = [{ itemCode: 'PIL-1', description: 'Pillow', qty: 2 }];
      return current.lines?.(doIds) ?? Response.json({ deliveryOrders: doIds.map((doId) => ({ doId, soNumbers: ['SO-1'], cannotShip, lines })) });
    }
    if (path === '/delivery-orders/postage-drafts') return current.drafts?.() ?? Response.json(CONTRACT_DRAFTS, { status: 201 });
    if (path === '/delivery-orders/postage-confirmed') {
      const doIds = body?.['doIds'] as string[];
      const answer = (await current.confirm?.(doIds)) ?? null;
      if (answer !== null) return answer;
      await owner`UPDATE scm.delivery_orders SET status = 'LOADED' WHERE id IN ${owner(doIds)} AND status = 'DRAFT'`;
      return Response.json({ deliveryOrders: doIds.map((doId) => ({ doId, confirmed: true, refusal: null })) });
    }
    if (path.endsWith('/cancel')) {
      const answer = current.cancel?.() ?? null;
      if (answer !== null) return answer;
      const doId = path.split('/')[2] ?? '';
      await owner`UPDATE scm.delivery_orders SET status = 'CANCELLED' WHERE id = ${doId}`;
      return Response.json({ doId, status: 'CANCELLED' });
    }
    if (path.endsWith('/picked-up') || path.endsWith('/delivered')) {
      const answer = (await current.shipped?.()) ?? null;
      if (answer !== null) return answer;
      const doId = path.split('/')[2] ?? '';
      const status = path.endsWith('/delivered') ? 'DELIVERED' : 'IN_TRANSIT';
      await owner`UPDATE scm.delivery_orders SET status = ${status} WHERE id = ${doId}`;
      return Response.json({ doId, status });
    }
    return Response.json({ sent: true, alreadySent: false });
  });
  const pathsCalled = () => calls.map(({ path }) => path);
  return { bindings: erp.bindings, calls, rules: current, pathsCalled };
}

type Erp = ReturnType<typeof erpWith>;

async function call(method: string, path: string, options: { erp: Erp; body?: unknown; companyId?: number; key?: string; settings?: object; capabilities?: string[] }) {
  const claims = operationsClaims({ companies: [HOUZS, COMPANY_2990], ...(options.capabilities === undefined ? {} : { position_capabilities: options.capabilities }) });
  const pass = await signedPass(claims, { exp: 4_000_000_000_000, iat: Date.now() - 1_000 });
  const headers: Record<string, string> = { Authorization: `Bearer ${LOGIN_TOKEN}`, 'X-Session-Pass': pass, 'X-Company-Id': String(options.companyId ?? HOUZS.id) };
  if (options.key !== undefined) headers['Idempotency-Key'] = options.key;
  const init = { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) };
  const response = await app.request(`/api/tms${path}`, init, { ...env, ...STAGING, BOOKING_QUEUE: queue, ...options.erp.bindings, ...options.settings });
  const text = await response.text();
  expect(text.toUpperCase()).not.toContain('FAKE');
  return { status: response.status, json: JSON.parse(text) as Record<string, unknown> };
}

const queued: BookingMessage[] = [];
const queue = {
  send: (message: BookingMessage) => {
    queued.push(message);
    return Promise.resolve();
  },
};
const fullQueue = { send: () => Promise.reject(new Error('over the daily limit')) };

async function deliver(message: BookingMessage, erp: Erp, settings: object) {
  const batch = createMessageBatch<BookingMessage>('houzs-tms-booking', [{ id: message.jobId, timestamp: Date.now(), attempts: 1, body: message }]);
  await worker.queue(batch, { ...env, HYPERDRIVE, ...STAGING, ...erp.bindings, ...settings });
  return getQueueResult(batch, createExecutionContext());
}

interface Slot {
  start: string;
  end: string;
}

async function firstSlot(): Promise<Slot> {
  const { json } = await call('GET', '/couriers', { erp: erpWith({}) });
  const [slot] = (json['couriers'] as { pickupSlots: Slot[] }[])[0]?.pickupSlots ?? [];
  if (slot === undefined) throw new Error('no pickup slot');
  return slot;
}

interface Result {
  doId: string;
  doNumber: string | null;
  result: string;
  trackingNo: string | null;
  feeEstimateSen: number | null;
  error: { kind: string; message: string } | null;
  note: string | null;
}

interface Job {
  jobId: string;
  finishedAt: string | null;
  parcels: Result[];
}

const FINISH_ONLY = { courier: null, pickupSlot: null };

async function pressBook(erp: Erp, doIds: string[], options: { details: object | null; settings: object; newOrder?: object }) {
  const newOrder = options.newOrder ?? { courier: 'SPX', pickupSlot: await firstSlot() };
  const body = { ...newOrder, parcels: doIds.map((doId) => ({ doId, details: options.details })) };
  const { status, json } = await call('POST', '/parcels/book', { erp, body, settings: options.settings });
  return { status, job: json as unknown as Job };
}

async function jobOf(jobId: string): Promise<Job> {
  const { status, json } = await call('GET', `/parcels/bookings/${jobId}`, { erp: erpWith({}) });
  expect(status).toBe(200);
  return json as unknown as Job;
}

function messageOf({ jobId }: Job): BookingMessage {
  const message = queued.find((one) => one.jobId === jobId);
  if (message === undefined) throw new Error('nothing was queued');
  return message;
}

async function finishOnly(erp: Erp, doIds: string[], settings: object): Promise<Result[]> {
  const { job } = await pressBook(erp, doIds, { details: null, settings, newOrder: FINISH_ONLY });
  await deliver(messageOf(job), erp, settings);
  return (await jobOf(job.jobId)).parcels;
}

async function book(erp: Erp, doIds: string[], details: object | null = null, settings: object = {}): Promise<Result[]> {
  const { status, job } = await pressBook(erp, doIds, { details, settings });
  expect(status).toBe(202);
  await deliver(messageOf(job), erp, settings);
  const { finishedAt, parcels } = await jobOf(job.jobId);
  expect(finishedAt).not.toBeNull();
  return parcels;
}

async function bookOne(erp: Erp, doId: string): Promise<Result> {
  const [result] = await book(erp, [doId]);
  if (result === undefined) throw new Error('no result');
  return result;
}

const addDraft = (id: string, columns: Record<string, string | number | null>) => owner`
  INSERT INTO scm.delivery_orders ${owner({
    id,
    company_id: HOUZS.id,
    do_number: `DO-${id.slice(-1)}`,
    debtor_name: 'Test Customer',
    phone: '012-345 6789',
    address1: '2 Jalan Contoh',
    address2: null,
    city: 'Kuala Lumpur',
    state: 'W.P. Kuala Lumpur',
    postcode: '50000',
    status: 'DRAFT',
    delivery_type: 'POSTAGE',
    warehouse_id: KL,
    courier_return_warehouse_id: KL,
    courier_weight_g: 1500,
    courier_declared_value_sen: 11800,
    ...columns,
  })}`;

async function savedDo(id: string) {
  const [row] = await owner`SELECT * FROM scm.delivery_orders WHERE id = ${id}`;
  if (row === undefined) throw new Error('no such DO');
  return row;
}

const attempts = () => owner`SELECT * FROM tms.courier_create_attempts ORDER BY created_at`;
const courierOrders = () => owner`SELECT * FROM tms.fake_courier_orders ORDER BY order_ref`;

interface EarlierAttempt {
  secondsAgo: number;
  answeredSecondsAgo: number | null;
  request?: JSONValue;
}

const addAttempt = (id: string, { secondsAgo, answeredSecondsAgo, request }: EarlierAttempt) => owner`
  INSERT INTO tms.courier_create_attempts (company_id, delivery_order_id, courier_code, order_ref, attempted_by, outcome, error_message, request, created_at, answered_at)
  VALUES (1, ${id}, 'FAKE', ${`DO-${id.slice(-1)}`}, 42, 'NOT_SURE', ${answeredSecondsAgo === null ? null : 'x'}, ${request === undefined ? null : owner.json(request)},
    now() - make_interval(secs => ${secondsAgo}), now() - make_interval(secs => ${answeredSecondsAgo}))`;

async function addUncertain(id: string, attempt: EarlierAttempt, columns: Record<string, string | number | null> = {}): Promise<void> {
  await addDraft(id, { courier_code: 'FAKE', courier_order_ref: `DO-${id.slice(-1)}`, ...columns });
  await addAttempt(id, attempt);
}

const TRACKING_NO = 'TEST000000000009';
const MADE_AT = '2026-12-20T01:00:00.000Z';

const addCourierOrder = (orderRef: string, ...statusCodes: string[]) => owner`
  INSERT INTO tms.fake_courier_orders (company_id, order_ref, tracking_no, recipient_postcode, weight_g, billed_weight_g, history)
  VALUES (1, ${orderRef}, ${TRACKING_NO}, '50000', 1500, 1500, ${owner.json(statusCodes.map((statusCode, day) => ({ statusCode, occurredAt: MADE_AT.replace('20T', `${String(20 + day)}T`) })))})`;

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await owner`TRUNCATE scm.delivery_orders, tms.courier_settings, tms.courier_create_attempts, tms.fake_courier_orders, tms.courier_status_events, tms.booking_jobs, tms.parcel_turns`;
  queued.length = 0;
  await owner`
    INSERT INTO tms.courier_settings (company_id, warehouse_id, sender_name, sender_phone, sender_address, sender_postcode)
    VALUES (1, ${KL}, 'Houzs KL', '03-12345678', '1 Jalan Ujian', '40000')`;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /api/tms/couriers', () => {
  it('gives SPX with its pickup slots', async () => {
    const { status, json } = await call('GET', '/couriers', { erp: erpWith({}) });
    expect(status).toBe(200);
    expect(json).toMatchObject({ couriers: [{ code: 'SPX', name: 'SPX', problem: null }] });
    expect(await firstSlot()).toEqual({ start: expect.stringMatching(/T02:00:00/) as unknown, end: expect.stringMatching(/T11:00:00/) as unknown });
  });

  it.each<[string, object]>([
    ['a company without couriers', { companyId: COMPANY_2990.id }],
    ['an empty list, the off switch', { settings: { ACTIVE_COURIERS: {} } }],
  ])('is not available for %s', async (_label, options) => {
    const { status, json } = await call('GET', '/couriers', { erp: erpWith({}), ...options });
    expect(status).toBe(503);
    expect(json).toEqual({ error: 'courier_not_available', message: 'Courier is not available yet, please contact IT.' });
  });

  it.each(['GET /couriers', 'POST /parcels', 'POST /parcels/book'])('%s needs Courier manage', async (endpoint) => {
    const [method = '', path = ''] = endpoint.split(' ');
    expect((await call(method, path, { erp: erpWith({}), capabilities: [] })).status).toBe(403);
  });

  it('shows why there are no slots and tells IT, when SPX cannot be asked', async () => {
    const erp = erpWith({});
    vi.stubGlobal('fetch', () => Promise.reject(new Error('connection lost')));
    const settings = { SIMULATED_COURIERS: [], SPX_BASE_URL: 'https://spx.test', SPX_APP_ID: '1', SPX_APP_SECRET: 'test-only', SPX_USER_ID: '2', SPX_USER_SECRET: 'test-only' };
    const { json } = await call('GET', '/couriers', { erp, settings });
    vi.unstubAllGlobals();
    expect(json).toMatchObject({ couriers: [{ code: 'SPX', pickupSlots: [], problem: expect.any(String) as unknown }] });
    expect(erp.calls).toMatchObject([{ path: '/alerts', body: { kind: 'CREATE_FAILED', dedupeKey: 'CREATE_FAILED:1:SPX:none' } }]);
  });
});

describe('POST /api/tms/parcels', () => {
  const EXAMPLE = spec.paths['/parcels'].post.requestBody.content['application/json'].example;

  it('has the ERP make the drafts, and saves the details on them', async () => {
    await addDraft(DO_1, { courier_weight_g: null });
    const erp = erpWith({});
    const { status, json } = await call('POST', '/parcels', { erp, body: EXAMPLE, key: KEY });
    expect(status).toBe(201);
    expect(json).toEqual({ parcels: [{ index: 0, doId: DO_1, doNumber: 'DO-2612-0042', detailsSaved: true }] });
    const [parcel] = EXAMPLE.parcels;
    expect(erp.calls).toEqual([{ path: '/delivery-orders/postage-drafts', key: KEY, body: { parcels: [{ warehouseId: parcel?.warehouseId, lines: parcel?.lines }] } }]);
    expect(await savedDo(DO_1)).toMatchObject({ courier_weight_g: 1500, courier_length_mm: 300, courier_declared_value_sen: 11800, courier_tracking_no: null, courier_order_ref: null });
  });

  it('says when the DO was made but its details were not saved', async () => {
    const { status, json } = await call('POST', '/parcels', { erp: erpWith({}), body: EXAMPLE, key: KEY });
    expect(status).toBe(201);
    expect(json).toMatchObject({ parcels: [{ doId: DO_1, detailsSaved: false }] });
  });

  it.each<[string, () => Response, number, { error: string; message: string }]>([
    ['goods not in stock', () => problem(409, 'not_ready', 'SO-1: Pillow is not in stock yet.'), 409, { error: 'parcels_refused', message: 'SO-1: Pillow is not in stock yet.' }],
    ['a create still running', () => problem(409, 'idempotency_in_flight', 'x'), 503, { error: 'erp_unavailable', message: 'The ERP did not answer. Please try again.' }],
    ['no answer', noAnswer, 503, { error: 'erp_unavailable', message: 'The ERP did not answer. Please try again.' }],
    ['a refused key', () => problem(401, 'bad_service_token', 'x'), 503, { error: 'erp_refused', message: 'Courier is not available yet, please contact IT.' }],
  ])('on %s from the ERP says so', async (_label, drafts, status, answer) => {
    expect(await call('POST', '/parcels', { erp: erpWith({ drafts }), body: EXAMPLE, key: KEY })).toEqual({ status, json: answer });
  });

  it('names every problem and asks the ERP nothing', async () => {
    const erp = erpWith({});
    const [parcel] = EXAMPLE.parcels;
    const heavy = { ...parcel, details: { ...DETAILS, weightG: 99_000 } };
    const { status, json } = await call('POST', '/parcels', { erp, key: KEY, body: { ...EXAMPLE, parcels: [parcel, heavy, { ...parcel, warehouseId: DO_1 }] } });
    expect(status).toBe(400);
    expect(json['message']).toMatch(/^Parcel 2: Weight is over .* Parcel 3: The sending warehouse has no sender details\./);
    expect((await call('POST', '/parcels', { erp, body: EXAMPLE })).status).toBe(400);
    expect(erp.calls).toEqual([]);
  });
});

describe('POST /api/tms/parcels/book', () => {
  it('books the parcel, has the ERP confirm the DO, and keeps the exact order sent', async () => {
    await addDraft(DO_1, {});
    const erp = erpWith({});
    const result = await bookOne(erp, DO_1);
    expect(result).toEqual({ doId: DO_1, doNumber: 'DO-1', result: 'BOOKED', trackingNo: expect.stringMatching(/^TEST\d{12}$/) as unknown, feeEstimateSen: 950, error: null, note: null });
    expect(erp.pathsCalled()).toEqual(['/delivery-orders/lines', '/delivery-orders/postage-confirmed']);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_code: 'FAKE', courier_order_ref: 'DO-1', courier_status: 'BOOKED', courier_last_error_kind: null });
    const [attempt] = await attempts();
    expect(attempt).toMatchObject({ outcome: 'OK', order_ref: 'DO-1', attempted_by: '42' });
    expect(attempt?.['request']).toMatchObject({
      recipient: { name: 'Test Customer', address: '2 Jalan Contoh, Kuala Lumpur, W.P. Kuala Lumpur', postcode: '50000' },
      sender: { name: 'Houzs KL' },
      items: [{ name: 'Pillow', quantity: 2 }],
      weightG: 1500,
    });
  });

  it('answers the same when pressed again, and asks no one', async () => {
    await addDraft(DO_1, {});
    const first = await bookOne(erpWith({}), DO_1);
    const erp = erpWith({});
    expect(await bookOne(erp, DO_1)).toEqual(first);
    expect(erp.calls).toEqual([]);
    expect(await courierOrders()).toHaveLength(1);
  });

  it('books once when two people press together', async () => {
    await addDraft(DO_1, {});
    const erp = erpWith({});
    const jobs = [await pressBook(erp, [DO_1], { details: null, settings: {} }), await pressBook(erp, [DO_1], { details: null, settings: {} })].map(({ job }) => job);
    await Promise.all(jobs.map((job) => deliver(messageOf(job), erp, {})));
    await Promise.all(jobs.map((job) => deliver(messageOf(job), erp, {})));
    const done = await Promise.all(jobs.map(({ jobId }) => jobOf(jobId)));
    expect(done.map(({ parcels }) => parcels[0]?.result)).toEqual(['BOOKED', 'BOOKED']);
    expect(await courierOrders()).toHaveLength(1);
    expect(await attempts()).toHaveLength(1);
  });

  it('gives each DO its own answer, in the order asked', async () => {
    await addDraft(DO_1, {});
    await addDraft(DO_2, { postcode: FakePostcode.NOT_COVERED });
    await addDraft(DO_3, { company_id: COMPANY_2990.id });
    const results = await book(erpWith({}), [DO_3, DO_2, DO_1]);
    expect(results.map(({ doNumber, result }) => [doNumber, result])).toEqual([[null, 'FAILED'], ['DO-2', 'FAILED'], ['DO-1', 'BOOKED']]);
    expect(await savedDo(DO_3)).toMatchObject({ status: 'DRAFT', courier_code: null });
  });

  it('leaves a parcel with a data problem as an open draft, tells no one, and books it once fixed', async () => {
    await addDraft(DO_1, { postcode: FakePostcode.NOT_COVERED });
    const erp = erpWith({});
    const problemText = 'The courier does not deliver to this postcode.';
    expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'FAILED', trackingNo: null, error: { kind: 'DATA', message: problemText } });
    expect(erp.pathsCalled()).toEqual(['/delivery-orders/lines']);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'DRAFT', courier_order_ref: null, courier_last_error_kind: 'DATA', courier_last_error_msg: problemText });
    await owner`UPDATE scm.delivery_orders SET postcode = '50000' WHERE id = ${DO_1}`;
    expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'BOOKED' });
    expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null, courier_last_error_msg: null });
  });

  it('uses the details sent with the booking, and checks them', async () => {
    await addDraft(DO_1, { courier_weight_g: null });
    expect(await bookOne(erpWith({}), DO_1)).toMatchObject({ result: 'FAILED', error: { message: 'Fill in the weight, declared value and return warehouse.' } });
    expect((await book(erpWith({}), [DO_1], { ...DETAILS, weightG: 99_000 }))[0]?.error?.message).toMatch(/^Weight is over/);
    expect(await courierOrders()).toHaveLength(0);
    expect((await book(erpWith({}), [DO_1], { ...DETAILS, weightG: 2_000 }))[0]).toMatchObject({ result: 'BOOKED' });
    expect(await savedDo(DO_1)).toMatchObject({ courier_weight_g: 2000 });
  });

  it('tells IT of a system failure with one key until a create works again', async () => {
    await addDraft(DO_1, { postcode: FakePostcode.COURIER_DOWN });
    await addDraft(DO_2, {});
    const erp = erpWith({});
    const keys = () => erp.calls.filter(({ path }) => path === '/alerts').map(({ body }) => (body as { dedupeKey: string }).dedupeKey);
    expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'FAILED', error: { kind: 'SYSTEM' } });
    await bookOne(erp, DO_1);
    expect(keys()).toEqual(['CREATE_FAILED:1:SPX:none', 'CREATE_FAILED:1:SPX:none']);
    expect((await attempts()).every((attempt) => attempt['outcome'] === 'SYSTEM_ERROR' && attempt['it_told_at'] !== null)).toBe(true);
    await bookOne(erp, DO_2);
    await bookOne(erp, DO_1);
    expect(keys()[2]).not.toBe(keys()[0]);
  });

  it('finds the order itself when the reply is lost', async () => {
    await addDraft(DO_1, { postcode: FakePostcode.REPLY_LOST });
    expect(await bookOne(erpWith({}), DO_1)).toMatchObject({ result: 'BOOKED', trackingNo: expect.stringMatching(/^TEST/) as unknown, feeEstimateSen: null });
    expect(await attempts()).toMatchObject([{ outcome: 'OK' }]);
  });

  it('sends nothing to the courier for goods the ERP will not ship', async () => {
    await addDraft(DO_1, {});
    const erp = erpWith({ cannotShip: 'SO-1 has no Pillow left to deliver.' });
    expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'FAILED', error: { kind: 'DATA', message: 'SO-1 has no Pillow left to deliver.' } });
    expect(await attempts()).toHaveLength(0);
    expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_msg: 'SO-1 has no Pillow left to deliver.', courier_order_ref: null });
  });

  it.each<[string, () => Response, string]>([
    ['gives no answer', noAnswer, 'The ERP did not answer. Nothing was sent to the courier. Please try again.'],
    ['refuses our key', () => problem(401, 'bad_service_token', 'x'), 'Courier is not available yet, please contact IT.'],
  ])('sends nothing and shows the row red when the ERP %s', async (_label, lines, message) => {
    await addDraft(DO_1, {});
    expect(await bookOne(erpWith({ lines }), DO_1)).toMatchObject({ result: 'FAILED', error: { kind: 'SYSTEM', message } });
    expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: 'SYSTEM', courier_last_error_msg: message, courier_order_ref: null });
    expect(await attempts()).toHaveLength(0);
  });

  it.each<[string, EarlierAttempt, string]>([
    ['an order the courier may still show', { secondsAgo: 20, answeredSecondsAgo: 20 }, NOT_YET],
    ['an answer that came after a long wait', { secondsAgo: 110, answeredSecondsAgo: 20 }, NOT_YET],
  ])('keeps the DO locked for %s', async (_label, attempt, message) => {
    await addUncertain(DO_1, attempt);
    expect(await bookOne(erpWith({}), DO_1)).toMatchObject({ result: 'NOT_CONFIRMED', error: { message } });
    expect(await savedDo(DO_1)).toMatchObject({ courier_order_ref: 'DO-1', courier_tracking_no: null });
    expect(await courierOrders()).toHaveLength(0);
  });

  it.each<[string, EarlierAttempt]>([
    ['the courier surely has no order', { secondsAgo: 90, answeredSecondsAgo: 90 }],
    ['the earlier request was cut off', { secondsAgo: 400, answeredSecondsAgo: null }],
  ])('books again when %s', async (_label, attempt) => {
    await addUncertain(DO_1, attempt);
    expect(await bookOne(erpWith({}), DO_1)).toMatchObject({ result: 'BOOKED' });
    expect(await courierOrders()).toHaveLength(1);
  });

  it('takes over an order the courier has, and does not book a second one', async () => {
    await addUncertain(DO_1, { secondsAgo: 20, answeredSecondsAgo: 20 });
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    expect(await bookOne(erpWith({}), DO_1)).toMatchObject({ result: 'BOOKED', trackingNo: 'TEST000000000009' });
    expect(await courierOrders()).toHaveLength(1);
    expect(await attempts()).toMatchObject([{ outcome: 'OK' }]);
  });

  it('cancels the DO when the courier has the order as cancelled', async () => {
    await addUncertain(DO_1, { secondsAgo: 20, answeredSecondsAgo: 20 });
    await addCourierOrder('DO-1', 'CANCELLED');
    expect(await bookOne(erpWith({}), DO_1)).toMatchObject({ result: 'CANCELLED', error: { message: 'The courier order was cancelled. Make a new parcel.' } });
    expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_status: 'CANCELLED' });
  });

  it('keeps the tracking number when the ERP does not answer, and repeats only the ERP step', async () => {
    await addDraft(DO_1, {});
    const erp = erpWith({ confirm: noAnswer });
    const pending = await bookOne(erp, DO_1);
    expect(pending).toMatchObject({ result: 'ERP_PENDING', error: { kind: 'SYSTEM', message: 'SPX has this order, but the ERP is not updated yet. The TMS will try again by itself.' } });
    expect(await savedDo(DO_1)).toMatchObject({ status: 'DRAFT', courier_tracking_no: pending.trackingNo, courier_last_error_kind: 'SYSTEM' });
    erp.rules.confirm = null;
    erp.calls.length = 0;
    expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'BOOKED', trackingNo: pending.trackingNo });
    expect(erp.pathsCalled()).toEqual(['/delivery-orders/postage-confirmed']);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_kind: null });
    expect(await courierOrders()).toHaveLength(1);
  });

  it('cancels at the courier and in the ERP when the goods are gone', async () => {
    await addDraft(DO_1, {});
    const gone = 'SO-1 has no Pillow left to deliver.';
    const confirm = (doIds: string[]) => Response.json({ deliveryOrders: doIds.map((doId) => ({ doId, confirmed: false, refusal: { error: 'over_remaining', message: gone } })) });
    const erp = erpWith({ confirm, cancel: noAnswer });
    expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'ERP_PENDING', error: { message: `${gone} The courier order is cancelled, but the ERP is not updated yet. The TMS will try again by itself.` } });
    expect((await courierOrders())[0]?.['history']).toMatchObject([{ statusCode: 'PENDING_PICKUP' }, { statusCode: 'CANCELLED' }]);
    erp.rules.cancel = null;
    expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'CANCELLED', error: { kind: 'DATA', message: gone } });
    expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_status: 'CANCELLED', courier_cancel_reason: gone, courier_cancelled_by: '42', courier_last_error_kind: null });
    expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'CANCELLED' });
  });

  it('shows a parcel made on staging as SPX in the list', async () => {
    await addDraft(DO_1, {});
    await bookOne(erpWith({}), DO_1);
    const { json } = await call('GET', '/parcels', { erp: erpWith({}) });
    expect(json).toMatchObject({ salesOrders: [{ parcels: [{ doId: DO_1, courier: 'SPX' }] }] });
  });

  it('answers at once, and the job has no results until the queue has run it', async () => {
    await addDraft(DO_1, {});
    const erp = erpWith({});
    const { status, job } = await pressBook(erp, [DO_1], { details: null, settings: {} });
    expect([status, job.finishedAt, job.parcels]).toEqual([202, null, []]);
    expect(await jobOf(job.jobId)).toEqual(job);
    expect(erp.calls).toEqual([]);
    const [message] = queued;
    if (message === undefined) throw new Error('nothing was queued');
    expect(message).toEqual({ companyId: 1, companyCode: HOUZS.code, userId: 42, jobId: job.jobId });
    expect((await deliver(message, erp, {})).explicitAcks).toEqual([job.jobId]);
    const calls = erp.calls.length;
    await deliver(message, erp, {});
    expect(erp.calls).toHaveLength(calls);
    expect(await jobOf(job.jobId)).toMatchObject({ finishedAt: expect.any(String) as unknown, parcels: [{ result: 'BOOKED' }] });
  });

  it('books in the request itself when the queue does not take the job', async () => {
    await addDraft(DO_1, {});
    const { status, job } = await pressBook(erpWith({}), [DO_1], { details: null, settings: { BOOKING_QUEUE: fullQueue } });
    expect(status).toBe(200);
    expect(job).toMatchObject({ finishedAt: expect.any(String) as unknown, parcels: [{ doId: DO_1, result: 'BOOKED' }] });
    expect(await jobOf(job.jobId)).toEqual(job);
  });

  it('gives a job only to its own company', async () => {
    await addDraft(DO_1, {});
    const { job } = await pressBook(erpWith({}), [DO_1], { details: null, settings: {} });
    const elsewhere = await call('GET', `/parcels/bookings/${job.jobId}`, { erp: erpWith({}), companyId: COMPANY_2990.id });
    expect([elsewhere.status, elsewhere.json['error']]).toEqual([404, 'booking_not_found']);
    expect((await call('GET', '/parcels/bookings/DO-1', { erp: erpWith({}) })).status).toBe(404);
  });

  it('is delivered again when it stops half way, and logs the DO numbers but no customer data', async () => {
    await addDraft(DO_1, {});
    vi.spyOn(FakeCourier.prototype, 'createOrders').mockRejectedValueOnce(new Error('Failed query', { cause: new Error('connection lost') }));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const erp = erpWith({});
    const { job } = await pressBook(erp, [DO_1], { details: null, settings: {} });
    const [message] = queued;
    if (message === undefined) throw new Error('nothing was queued');
    expect((await deliver(message, erp, {})).retryMessages).toMatchObject([{ msgId: job.jobId }]);
    expect((await jobOf(job.jobId)).finishedAt).toBeNull();
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: 'booking-stopped', deliveryOrders: ['DO-1'], reason: 'connection lost' }));
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/Test Customer|Jalan Contoh|345 6789/);
  });

  it('tells IT the first time the courier cannot say whether it has the order', async () => {
    await addDraft(DO_1, { postcode: FakePostcode.REPLY_LOST });
    vi.spyOn(FakeCourier.prototype, 'findOrders').mockImplementation((_by, ids) =>
      Promise.resolve(ids.map((id) => ({ id, result: { outcome: Outcome.FAILED, failure: { kind: CourierErrorKind.SYSTEM, message: 'The courier cannot be reached.', rawCode: null, rawReply: null } } }))),
    );
    const erp = erpWith({});
    expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'NOT_CONFIRMED', error: { message: NOT_YET } });
    expect(erp.calls.filter(({ path }) => path === '/alerts')).toMatchObject([{ body: { kind: 'CREATE_FAILED', dedupeKey: 'CREATE_FAILED:1:SPX:none' } }]);
    expect(await attempts()).toMatchObject([{ outcome: 'NOT_SURE', it_told_at: expect.any(Date) as unknown, answered_at: expect.any(Date) as unknown }]);
    await bookOne(erp, DO_1);
    expect(erp.calls.filter(({ path }) => path === '/alerts')).toMatchObject([{}, { body: { dedupeKey: 'CREATE_FAILED:1:SPX:none' } }]);
  });

  it('keeps one bell key when many creates worked at the same moment', async () => {
    const ids = ['a', 'f', '3', 'c', '1'].map((digit) => `${digit.repeat(8)}-0000-4000-8000-000000000000`);
    for (const id of ids) {
      await owner`INSERT INTO tms.courier_create_attempts (id, company_id, delivery_order_id, courier_code, order_ref, attempted_by, outcome, created_at)
        VALUES (${id}, 1, ${DO_2}, 'FAKE', 'DO-2', 42, 'OK', '2026-12-20T00:00:00Z')`;
    }
    await addDraft(DO_1, { postcode: FakePostcode.COURIER_DOWN });
    const erp = erpWith({});
    await bookOne(erp, DO_1);
    expect(erp.calls.at(-1)).toMatchObject({ path: '/alerts', body: { dedupeKey: `CREATE_FAILED:1:SPX:${ids[1] ?? ''}` } });
  });

  it('sends nothing new while the courier is switched off, but finishes an order it already has', async () => {
    const off = { ACTIVE_COURIERS: {} };
    await addDraft(DO_1, {});
    await addDraft(DO_2, { courier_code: 'FAKE', courier_order_ref: 'DO-2', courier_tracking_no: 'TEST000000000002', courier_status: 'BOOKED' });
    await addUncertain(DO_3, { secondsAgo: 90, answeredSecondsAgo: 90 });
    await addCourierOrder('DO-2', 'PENDING_PICKUP');
    await owner`UPDATE tms.fake_courier_orders SET tracking_no = 'TEST000000000002'`;
    await addCourierOrder('DO-3', 'PENDING_PICKUP');
    const results = await book(erpWith({}), [DO_1, DO_2, DO_3], null, off);
    expect(results.map(({ result }) => result)).toEqual(['FAILED', 'BOOKED', 'BOOKED']);
    expect(results[0]?.error).toEqual({ kind: 'SYSTEM', message: 'Courier is not available yet, please contact IT.' });
    expect(await courierOrders()).toHaveLength(2);
  });

  it('leaves the row red when it is cut off between the courier and the ERP', async () => {
    await addDraft(DO_1, {});
    const seen: unknown[] = [];
    const confirm = () => {
      seen.push(owner`SELECT courier_tracking_no, courier_last_error_kind, courier_last_error_msg FROM scm.delivery_orders WHERE id = ${DO_1}`.execute());
      return null;
    };
    expect(await bookOne(erpWith({ confirm }), DO_1)).toMatchObject({ result: 'BOOKED' });
    expect(await Promise.all(seen)).toMatchObject([[{ courier_last_error_kind: 'SYSTEM', courier_last_error_msg: 'SPX has this order, but the ERP is not updated yet. The TMS will try again by itself.' }]]);
    expect(await savedDo(DO_1)).toMatchObject({ courier_last_error_kind: null });
  });

  it.each<[string, string, string, object]>([
    ['cancelled, so its courier order is cancelled too', 'CANCELLED', 'CANCELLED', { status: 'CANCELLED', courier_status: 'CANCELLED', courier_tracking_no: 'TEST000000000009' }],
    ['confirmed by hand, and keeps the tracking number', 'LOADED', 'BOOKED', { status: 'LOADED', courier_tracking_no: 'TEST000000000009', courier_last_error_kind: null }],
  ])('asks the courier first about a locked DO that was %s', async (_label, status, result, saved) => {
    await addUncertain(DO_1, { secondsAgo: 90, answeredSecondsAgo: 90 }, { status });
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    expect(await bookOne(erpWith({}), DO_1)).toMatchObject({ result });
    expect(await savedDo(DO_1)).toMatchObject(saved);
  });

  it('unlocks a DO that is no draft any more when the courier surely has no order', async () => {
    await addUncertain(DO_1, { secondsAgo: 90, answeredSecondsAgo: 90 }, { status: 'LOADED' });
    expect(await bookOne(erpWith({}), DO_1)).toMatchObject({ result: 'FAILED', error: { message: 'This delivery order is no longer a draft, so it cannot be booked.' } });
    expect(await savedDo(DO_1)).toMatchObject({ courier_order_ref: null });
  });

  it('puts the details of the earlier order back when the courier turns out to have that one', async () => {
    const slot = { start: '2026-12-21T02:00:00.000Z', end: '2026-12-21T11:00:00.000Z' };
    const sent = { orderRef: 'DO-1', weightG: 900, lengthMm: 100, widthMm: null, heightMm: null, declaredValueSen: 5000, returnWarehouseId: KL, pickupSlot: slot };
    await addDraft(DO_1, {});
    await addAttempt(DO_1, { secondsAgo: 3600, answeredSecondsAgo: 3600, request: sent });
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    await owner`UPDATE tms.fake_courier_orders SET pickup_date = '2026-12-21', weight_g = 900`;
    const [result] = await book(erpWith({}), [DO_1], { ...DETAILS, weightG: 2_000 });
    expect(result).toMatchObject({ result: 'BOOKED', trackingNo: 'TEST000000000009' });
    expect(result?.note).toMatch(/^SPX already has an order for this parcel\. The pickup is on 21 Dec 2026, 10:00 to 19:00\. Your choice of .* was not used\. The weight, size, value or return warehouse you filled in was not used\.$/);
    expect(await savedDo(DO_1)).toMatchObject({ courier_weight_g: 900, courier_length_mm: 100, courier_width_mm: null, courier_declared_value_sen: 5000, courier_pickup_slot_start: new Date(slot.start) });
    expect((await attempts()).map(({ outcome }) => outcome as string)).toEqual(['OK', 'SYSTEM_ERROR']);
  });

  it('brings the ERP up to date with an order that was already delivered', async () => {
    await addUncertain(DO_1, { secondsAgo: 90, answeredSecondsAgo: 90 });
    await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKED_UP', 'DELIVERED');
    const erp = erpWith({ shipped: noAnswer });
    expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'ERP_PENDING' });
    expect(await savedDo(DO_1)).toMatchObject({ courier_status: 'DELIVERED', courier_last_error_kind: 'SYSTEM' });
    erp.rules.shipped = null;
    erp.calls.length = 0;
    expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'BOOKED' });
    expect(erp.calls).toMatchObject([
      { path: `/delivery-orders/${DO_1}/picked-up`, body: { pickedUpAt: '2026-12-21T01:00:00.000Z' } },
      { path: `/delivery-orders/${DO_1}/delivered`, body: { deliveredAt: '2026-12-22T01:00:00.000Z' } },
    ]);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'DELIVERED', courier_last_error_kind: null });
    expect(await owner`SELECT status_code FROM tms.courier_status_events WHERE processed_at IS NOT NULL ORDER BY occurred_at`).toHaveLength(3);
  });

  const GONE = 'SO-1 has no Pillow left to deliver.';
  const refuse = (doIds: string[]) => Response.json({ deliveryOrders: doIds.map((doId) => ({ doId, confirmed: false, refusal: { error: 'over_remaining', message: GONE } })) });
  const addBooked = (columns: Record<string, string | number | null>) => addDraft(DO_1, { courier_code: 'FAKE', courier_order_ref: 'DO-1', courier_tracking_no: 'TEST000000000009', courier_status: 'BOOKED', ...columns });

  it('counts a parcel as sent when the goods are gone but the courier has collected it', async () => {
    await addBooked({});
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    const confirm = async (doIds: string[]) => {
      await owner`UPDATE tms.fake_courier_orders SET history = history || ${owner.json([{ statusCode: 'PICKED_UP', occurredAt: '2026-12-21T01:00:00.000Z' }])}`;
      return refuse(doIds);
    };
    const erp = erpWith({ confirm });
    expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'BOOKED' });
    expect(erp.pathsCalled()).toEqual(['/delivery-orders/postage-confirmed', `/delivery-orders/${DO_1}/picked-up`]);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_status: 'IN_TRANSIT', courier_last_error_kind: null });
  });

  it('says why when the courier refuses to cancel a parcel it has not collected', async () => {
    await addBooked({});
    await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKUP_FAILED');
    expect(await bookOne(erpWith({ confirm: refuse }), DO_1)).toMatchObject({
      result: 'ERP_PENDING',
      error: { message: `${GONE} SPX could not cancel its order. Only a parcel still waiting for pickup can be cancelled.` },
    });
  });

  it('does not ask again and again to cancel a cancelled DO whose parcel is gone', async () => {
    await addBooked({ status: 'CANCELLED' });
    await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKED_UP');
    const erp = erpWith({});
    const message = 'This delivery order is cancelled, but the courier has already collected the parcel. Please contact the courier.';
    expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'ERP_PENDING', error: { message } });
    expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_status: 'IN_TRANSIT' });
    expect(erp.calls).toEqual([]);
  });

  it('waits for a parcel someone else holds without holding another one, so two people never block each other', async () => {
    await addDraft(DO_2, {});
    await addDraft(DO_1, {});
    let booking: Promise<Result[]> | null = null;
    await owner.begin(async (tx) => {
      await tx`SELECT id FROM scm.delivery_orders WHERE id = ${DO_1} FOR UPDATE`;
      booking = book(erpWith({}), [DO_2, DO_1], DETAILS);
      const waiting = () => tx`SELECT 1 FROM pg_locks WHERE NOT granted`;
      while ((await waiting()).length === 0);
      expect(await tx`SELECT id FROM scm.delivery_orders WHERE id = ${DO_2} FOR UPDATE SKIP LOCKED`).toHaveLength(1);
    });
    expect((await (booking as Promise<Result[]> | null))?.map(({ result }) => result)).toEqual(['BOOKED', 'BOOKED']);
  });

  describe('asks SPX first when a booking is finished later', () => {
    it('cancels the DO when the reply to the cancel was lost but SPX shows it cancelled', async () => {
      await addBooked({});
      await addCourierOrder('DO-1', 'PENDING_PICKUP');
      await owner`UPDATE tms.fake_courier_orders SET recipient_postcode = ${FakePostcode.REPLY_LOST}`;
      expect(await bookOne(erpWith({ confirm: refuse }), DO_1)).toMatchObject({ result: 'CANCELLED', error: { message: GONE } });
      expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_status: 'CANCELLED' });
    });

    it('never confirms a DO whose order SPX has cancelled', async () => {
      await addBooked({});
      await addCourierOrder('DO-1', 'PENDING_PICKUP', 'CANCELLED');
      const erp = erpWith({});
      expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'CANCELLED' });
      expect(erp.pathsCalled()).toEqual([`/delivery-orders/${DO_1}/cancel`]);
    });

    it.each<[string, { outcome: Outcome.OK; value: null } | { outcome: Outcome.FAILED; failure: CourierFailure }, string, string[]]>([
      ['gives no answer', { outcome: Outcome.FAILED, failure: { kind: CourierErrorKind.SYSTEM, message: 'x', rawCode: null, rawReply: null } }, 'SPX has this order, but the ERP is not updated yet. The TMS will try again by itself.', ['/alerts']],
      ['has no such order', { outcome: Outcome.OK, value: null }, 'SPX has no order with this tracking number. Please contact IT.', []],
    ])('leaves the row red and the stock alone when SPX %s', async (_label, result, message, paths) => {
      await addBooked({});
      vi.spyOn(FakeCourier.prototype, 'findOrders').mockImplementation((_by, ids) => Promise.resolve(ids.map((id) => ({ id, result }))));
      const erp = erpWith({});
      expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'ERP_PENDING', error: { message } });
      expect(erp.pathsCalled()).toEqual(paths);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'DRAFT', courier_last_error_kind: 'SYSTEM', courier_last_error_msg: message });
    });

    it('goes by the whole history when the last code is unknown', async () => {
      await addBooked({});
      await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKED_UP', 'RETURNING', 'NEW_CODE');
      const erp = erpWith({});
      expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'BOOKED' });
      expect(erp.pathsCalled()).toEqual([`/delivery-orders/${DO_1}/picked-up`]);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_status: 'PROBLEM', courier_status_code: 'NEW_CODE' });
    });

    it('never puts an older status over a newer one', async () => {
      await addBooked({ status: 'LOADED', courier_status: 'DELIVERING', courier_status_code: 'OUT_FOR_DELIVERY', courier_status_at: '2026-12-30T00:00:00Z', courier_last_error_kind: 'SYSTEM', courier_last_error_msg: 'x' });
      await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKED_UP');
      await bookOne(erpWith({}), DO_1);
      expect(await savedDo(DO_1)).toMatchObject({ courier_status: 'DELIVERING', courier_status_code: 'OUT_FOR_DELIVERY' });
    });

    const findsOrder = (...history: { status: CourierStatus; statusCode: string; occurredAt: Date | null }[]) => {
      const booked = { pickupDate: null, weightG: null, lengthMm: null, widthMm: null, heightMm: null, declaredValueSen: null };
      const value = { orderRef: 'DO-1', trackingNo: TRACKING_NO, booked, history: history.map((update) => ({ ...update, raw: {} })) };
      vi.spyOn(FakeCourier.prototype, 'findOrders').mockImplementation((_by, ids) => Promise.resolve(ids.map((id) => ({ id, result: { outcome: Outcome.OK, value } }))));
    };
    const at = (hour: string) => new Date(`2026-12-21T${hour}:00Z`);
    const pending = (occurredAt: Date | null) => ({ status: CourierStatus.BOOKED, statusCode: 'PENDING_PICKUP', occurredAt });

    it('cancels the DO when SPX says cancelled, also with a time before that of the status it had', async () => {
      await addBooked({ courier_status_code: 'PENDING_PICKUP', courier_status_at: '2026-12-21T10:05:00Z' });
      findsOrder(pending(at('10:00')), { status: CourierStatus.CANCELLED, statusCode: 'CANCELLED', occurredAt: at('10:00') });
      const erp = erpWith({});
      expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'CANCELLED' });
      expect(erp.pathsCalled()).toEqual([`/delivery-orders/${DO_1}/cancel`]);
    });

    it('leaves the status time empty when SPX does not say it, so the next status with a time is shown', async () => {
      await addBooked({ courier_status_at: '2026-12-21T09:59:00Z' });
      findsOrder(pending(null));
      const erp = erpWith({ confirm: noAnswer });
      expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'ERP_PENDING' });
      expect(await savedDo(DO_1)).toMatchObject({ courier_status_code: 'PENDING_PICKUP', courier_status_at: null });
      findsOrder(pending(at('10:00')), { status: CourierStatus.IN_TRANSIT, statusCode: 'PICKED_UP', occurredAt: at('11:00') });
      expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'BOOKED' });
      expect(await savedDo(DO_1)).toMatchObject({ courier_status: 'IN_TRANSIT', courier_status_at: at('11:00') });
    });

    it('never puts a status without a time over one with a time', async () => {
      await addBooked({ status: 'LOADED', courier_status: 'DELIVERING', courier_status_code: 'OUT_FOR_DELIVERY', courier_status_at: '2026-12-21T12:00:00Z', courier_last_error_kind: 'SYSTEM', courier_last_error_msg: 'x' });
      findsOrder(pending(null));
      await bookOne(erpWith({}), DO_1);
      expect(await savedDo(DO_1)).toMatchObject({ courier_status: 'DELIVERING', courier_status_at: at('12:00') });
    });

    it('tells the ERP that a parcel is delivered, also when SPX does not say when', async () => {
      await addBooked({ courier_status_code: 'PENDING_PICKUP', courier_status_at: '2026-12-21T10:00:00Z' });
      findsOrder({ status: CourierStatus.DELIVERED, statusCode: 'DELIVERED', occurredAt: null });
      const erp = erpWith({});
      expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'BOOKED' });
      expect(erp.pathsCalled()).toEqual([`/delivery-orders/${DO_1}/picked-up`, `/delivery-orders/${DO_1}/delivered`]);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'DELIVERED', courier_status: 'DELIVERED', courier_status_at: null });
      expect(await owner`SELECT 1 FROM tms.courier_status_events`).toEqual([]);
    });

    it('does not send staff to IT within a minute of the booking, because SPX can be slow to show a new order', async () => {
      const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1_000).toISOString();
      await addBooked({ courier_booked_at: secondsAgo(5) });
      vi.spyOn(FakeCourier.prototype, 'findOrders').mockImplementation((_by, ids) => Promise.resolve(ids.map((id) => ({ id, result: { outcome: Outcome.OK, value: null } }))));
      const erp = erpWith({});
      const message = 'SPX has this order, but the ERP is not updated yet. The TMS will try again by itself.';
      expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'ERP_PENDING', error: { message } });
      expect(erp.calls).toEqual([]);
      await owner`UPDATE scm.delivery_orders SET courier_booked_at = ${secondsAgo(61)}`;
      expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'ERP_PENDING', error: { message: 'SPX has no order with this tracking number. Please contact IT.' } });
    });

    it('keeps a status open that arrives while the ERP is called, and tells the ERP the next time', async () => {
      await addBooked({});
      await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKED_UP');
      const delivered = { statusCode: 'DELIVERED', occurredAt: '2026-12-22T01:00:00.000Z' };
      const shipped = async () => {
        await owner`INSERT INTO tms.courier_status_events (company_id, delivery_order_id, courier_code, tracking_no, status_code, courier_status, occurred_at, received_at, source, raw)
          VALUES (1, ${DO_1}, 'FAKE', ${TRACKING_NO}, 'DELIVERED', 'DELIVERED', ${delivered.occurredAt}, now(), 'WEBHOOK', '{}')`;
        return null;
      };
      const erp = erpWith({ shipped });
      await bookOne(erp, DO_1);
      const openEvents = () => owner`SELECT status_code FROM tms.courier_status_events WHERE processed_at IS NULL`;
      expect(await openEvents()).toEqual([{ status_code: 'DELIVERED' }]);
      await owner`UPDATE tms.fake_courier_orders SET history = history || ${owner.json([delivered])}`;
      erp.rules.shipped = null;
      await bookOne(erp, DO_1);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'DELIVERED' });
      expect(await openEvents()).toEqual([]);
    });

    it('leaves the alerts and messages of a found status open when the ERP is done', async () => {
      await addBooked({});
      await addCourierOrder('DO-1', 'PENDING_PICKUP', 'PICKED_UP');
      await bookOne(erpWith({}), DO_1);
      expect(await owner`SELECT 1 FROM tms.courier_status_events WHERE processed_at IS NOT NULL AND notified_at IS NULL`).toHaveLength(2);
    });
  });

  describe('an order SPX already has', () => {
    const slotOn = (day: string) => ({ start: `2026-12-${day}T02:00:00.000Z`, end: `2026-12-${day}T11:00:00.000Z` });
    const sentFor = (day: string) => ({ orderRef: 'DO-1', weightG: 1500, lengthMm: null, widthMm: null, heightMm: null, declaredValueSen: 11800, returnWarehouseId: KL, pickupSlot: slotOn(day) });

    async function addTwoAttempts(pickupDate: string | null) {
      await addUncertain(DO_1, { secondsAgo: 3600, answeredSecondsAgo: 3600, request: sentFor('24') }, { courier_pickup_slot_start: slotOn('25').start, courier_pickup_slot_end: slotOn('25').end });
      await addAttempt(DO_1, { secondsAgo: 60, answeredSecondsAgo: 60, request: sentFor('25') });
      await owner`INSERT INTO tms.fake_courier_orders (company_id, order_ref, tracking_no, recipient_postcode, weight_g, billed_weight_g, pickup_date, history)
        VALUES (1, 'DO-1', ${TRACKING_NO}, '50000', 1500, 1500, ${pickupDate}, ${owner.json([{ statusCode: 'PENDING_PICKUP', occurredAt: new Date().toISOString() }])})`;
    }

    it('gives the DO the pickup day SPX says, not that of the newest attempt, and tells staff each time', async () => {
      await addTwoAttempts('2026-12-24');
      const note = 'SPX already has an order for this parcel. The pickup is on 24 Dec 2026, 10:00 to 19:00. Your choice of 25 Dec 2026, 10:00 to 19:00 was not used.';
      expect((await finishOnly(erpWith({}), [DO_1], {}))[0]).toMatchObject({ result: 'BOOKED', note });
      expect((await finishOnly(erpWith({}), [DO_1], {}))[0]).toMatchObject({ result: 'BOOKED', note });
      expect(await savedDo(DO_1)).toMatchObject({ courier_pickup_slot_start: new Date(slotOn('24').start) });
      expect((await attempts()).map(({ outcome }) => outcome as string)).toEqual(['OK', 'SYSTEM_ERROR']);
    });

    it('does not guess the pickup time when SPX does not say it, and asks staff to check', async () => {
      await addTwoAttempts(null);
      const [result] = await finishOnly(erpWith({}), [DO_1], {});
      expect(result).toMatchObject({ result: 'BOOKED', note: 'SPX already has an order for this parcel, but its pickup time is not known. Please check it with SPX.' });
      expect(await savedDo(DO_1)).toMatchObject({ courier_pickup_slot_start: null, courier_weight_g: 1500 });
    });

    it('tells staff that a new slot was not used, after one lost reply', async () => {
      await addUncertain(DO_1, { secondsAgo: 90, answeredSecondsAgo: 90, request: sentFor('20') });
      await addCourierOrder('DO-1', 'PENDING_PICKUP');
      expect((await bookOne(erpWith({}), DO_1)).note).toMatch(/^SPX already has an order for this parcel\. The pickup is on 20 Dec 2026, 10:00 to 19:00\. Your choice of .* was not used\.$/);
      expect((await attempts()).map(({ outcome }) => outcome as string)).toEqual(['OK']);
    });

    it('says nothing when the order found is the one staff asked for last', async () => {
      await addTwoAttempts('2026-12-25');
      expect((await finishOnly(erpWith({}), [DO_1], {}))[0]).toMatchObject({ result: 'BOOKED', note: null });
    });

    it('tells staff that the weight they filled in last was not used', async () => {
      await addUncertain(DO_1, { secondsAgo: 3600, answeredSecondsAgo: 3600, request: { ...sentFor('24'), weightG: 900 } });
      await addAttempt(DO_1, { secondsAgo: 90, answeredSecondsAgo: 90, request: sentFor('24') });
      await addCourierOrder('DO-1', 'PENDING_PICKUP');
      await owner`UPDATE tms.fake_courier_orders SET pickup_date = '2026-12-24', weight_g = 900`;
      const note = 'SPX already has an order for this parcel. The weight, size, value or return warehouse you filled in was not used.';
      expect((await finishOnly(erpWith({}), [DO_1], {}))[0]).toMatchObject({ result: 'BOOKED', note });
      expect(await savedDo(DO_1)).toMatchObject({ courier_weight_g: 900 });
    });

    it('is finished without a slot, also while the courier is switched off', async () => {
      await addUncertain(DO_1, { secondsAgo: 90, answeredSecondsAgo: 90 });
      await addCourierOrder('DO-1', 'PENDING_PICKUP');
      expect(await finishOnly(erpWith({}), [DO_1], { ACTIVE_COURIERS: {} })).toMatchObject([{ result: 'BOOKED', trackingNo: TRACKING_NO }]);
    });
  });

  it('asks for a slot only when the courier turns out to have no order', async () => {
    await addUncertain(DO_1, { secondsAgo: 90, answeredSecondsAgo: 90 });
    const message = 'The courier has no order for this parcel. Pick a pickup slot and book it again.';
    expect(await finishOnly(erpWith({}), [DO_1], {})).toMatchObject([{ result: 'FAILED', error: { kind: 'DATA', message } }]);
    expect(await savedDo(DO_1)).toMatchObject({ courier_order_ref: null, courier_last_error_msg: message });
    expect(await courierOrders()).toHaveLength(0);
  });

  it.each<[string, Record<string, string | null>, string]>([
    ['no address line 1', { address1: ' ' }, 'Customer address line 1 is missing.'],
    ['a dash', { address1: '-' }, 'Customer address line 1 is not an address.'],
    ['only numbers', { address1: '21 21 21' }, 'Customer address line 1 is not an address.'],
    ['no state', { state: null }, 'Customer state is missing.'],
    ['no postcode', { postcode: null }, 'Customer postcode must be 5 digits.'],
  ])('sends nothing to the courier for an address with %s', async (_label, columns, message) => {
    await addDraft(DO_1, columns);
    expect(await bookOne(erpWith({}), DO_1)).toMatchObject({ result: 'FAILED', error: { kind: 'DATA', message } });
    expect(await attempts()).toHaveLength(0);
  });

  describe('one at a time works on a DO (D24)', () => {
    const turns = () => owner`SELECT delivery_order_id, holder FROM tms.parcel_turns`;
    const addTurn = (doId: string) => owner`INSERT INTO tms.parcel_turns (company_id, delivery_order_id, holder, expires_at) VALUES (1, ${doId}, ${KEY}, now() + interval '5 minutes')`;

    it('books the others, and comes back for a DO that someone else is working on', async () => {
      await addDraft(DO_1, {});
      await addDraft(DO_2, {});
      await addTurn(DO_1);
      const erp = erpWith({});
      const { job } = await pressBook(erp, [DO_1, DO_2], { details: null, settings: {} });
      expect((await deliver(messageOf(job), erp, {})).retryMessages).toHaveLength(1);
      expect(await jobOf(job.jobId)).toMatchObject({ finishedAt: null, parcels: [{ doId: DO_2, result: 'BOOKED' }] });
      expect(await savedDo(DO_1)).toMatchObject({ courier_order_ref: null });
      await owner`UPDATE tms.parcel_turns SET expires_at = now() - interval '1 second'`;
      expect((await deliver(messageOf(job), erp, {})).explicitAcks).toHaveLength(1);
      expect(await jobOf(job.jobId)).toMatchObject({ finishedAt: expect.any(String) as unknown, parcels: [{ doId: DO_1, result: 'BOOKED' }, { doId: DO_2, result: 'BOOKED' }] });
      expect(await turns()).toEqual([]);
    });

    it('says that the DO is being booked when there is no queue to come back with', async () => {
      await addDraft(DO_1, {});
      await addTurn(DO_1);
      const { job } = await pressBook(erpWith({}), [DO_1], { details: null, settings: { BOOKING_QUEUE: fullQueue } });
      expect(job).toMatchObject({ finishedAt: expect.any(String) as unknown, parcels: [{ doNumber: 'DO-1', result: 'NOT_CONFIRMED', error: { message: BEING_BOOKED } }] });
      expect(await turns()).toMatchObject([{ holder: KEY }]);
    });

    it('gives its turns back in id order, so it never blocks someone who takes the same ones', async () => {
      await addTurn(DO_2);
      await addTurn(DO_1);
      await owner`ANALYZE tms.parcel_turns`;
      let releasing: Promise<void> | null = null;
      await owner.begin(async (tx) => {
        await tx`SELECT 1 FROM tms.parcel_turns WHERE delivery_order_id = ${DO_1} FOR UPDATE`;
        releasing = inCompany(HYPERDRIVE.connectionString, 1, (db) => releaseTurns(db, 1, [DO_1, DO_2], KEY));
        while ((await tx`SELECT 1 FROM pg_locks WHERE NOT granted`).length === 0);
        expect(await tx`SELECT 1 FROM tms.parcel_turns WHERE delivery_order_id = ${DO_2} FOR UPDATE SKIP LOCKED`).toHaveLength(1);
      });
      await (releasing as Promise<void> | null);
      expect(await turns()).toEqual([]);
    });

    it('saves nothing when it lost its turn on the way', async () => {
      await addDraft(DO_1, {});
      vi.spyOn(FakeCourier.prototype, 'createOrders').mockImplementation(async (orders) => {
        await owner`UPDATE tms.parcel_turns SET holder = ${KEY}`;
        return orders.map(({ orderRef }) => ({ id: orderRef, result: { outcome: Outcome.OK, value: { trackingNo: TRACKING_NO, feeEstimateSen: 1 } } }));
      });
      const { job } = await pressBook(erpWith({}), [DO_1], { details: null, settings: {} });
      expect((await deliver(messageOf(job), erpWith({}), {})).retryMessages).toHaveLength(1);
      expect(await savedDo(DO_1)).toMatchObject({ courier_tracking_no: null });
      expect(await turns()).toMatchObject([{ holder: KEY }]);
    });

    it('shows a cut-off booking red, and finishes it by itself once 5 minutes have passed', async () => {
      await addDraft(DO_1, {});
      vi.spyOn(FakeCourier.prototype, 'createOrders').mockRejectedValueOnce(new Error('connection lost'));
      const erp = erpWith({});
      const { job } = await pressBook(erp, [DO_1], { details: null, settings: {} });
      await deliver(messageOf(job), erp, {});
      expect(await savedDo(DO_1)).toMatchObject({ courier_order_ref: 'DO-1', courier_last_error_kind: 'SYSTEM', courier_last_error_msg: NOT_YET });
      expect((await deliver(messageOf(job), erp, {})).retryMessages).toHaveLength(1);
      expect((await jobOf(job.jobId)).finishedAt).toBeNull();
      expect(await courierOrders()).toHaveLength(0);
      await owner`UPDATE tms.courier_create_attempts SET created_at = now() - interval '6 minutes'`;
      expect((await deliver(messageOf(job), erp, {})).explicitAcks).toHaveLength(1);
      expect(await jobOf(job.jobId)).toMatchObject({ parcels: [{ result: 'BOOKED' }] });
      expect(await courierOrders()).toHaveLength(1);
      expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_last_error_kind: null });
    });
  });

  it('waits for a parcel without holding another one, also when it saves what the courier answered', async () => {
    await addDraft(DO_1, {});
    await addDraft(DO_2, {});
    const failure = { kind: CourierErrorKind.DATA, message: 'x', rawCode: null, rawReply: null };
    const asked = Promise.withResolvers<undefined>();
    const mayAnswer = Promise.withResolvers<undefined>();
    vi.spyOn(FakeCourier.prototype, 'createOrders').mockImplementation(async (orders) => {
      asked.resolve(undefined);
      await mayAnswer.promise;
      return orders.map(({ orderRef }) => ({ id: orderRef, result: orderRef === 'DO-1' ? { outcome: Outcome.FAILED, failure } : { outcome: Outcome.OK, value: { trackingNo: TRACKING_NO, feeEstimateSen: 1 } } }));
    });
    const booking = book(erpWith({}), [DO_2, DO_1]);
    await asked.promise;
    await owner.begin(async (tx) => {
      await tx`SELECT id FROM scm.delivery_orders WHERE id = ${DO_1} FOR UPDATE`;
      mayAnswer.resolve(undefined);
      while ((await tx`SELECT 1 FROM pg_locks WHERE NOT granted`).length === 0);
      expect(await tx`SELECT id FROM scm.delivery_orders WHERE id = ${DO_2} FOR UPDATE SKIP LOCKED`).toHaveLength(1);
    });
    expect((await booking).map(({ result }) => result)).toEqual(['BOOKED', 'FAILED']);
  });
});
