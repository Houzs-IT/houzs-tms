import { env } from 'cloudflare:workers';
import postgres from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import spec from '../contracts/tms.openapi.json';
import { FakePostcode } from '../src/courier/fake/fake-courier';
import { app } from '../src/index';
import { COMPANY_2990, HOUZS, LOGIN_TOKEN, operationsClaims, signedPass } from '../test/auth/passes';
import { CONTRACT_DRAFTS, fakeErp } from '../test/erp/fake-erp';

const { TEST_OWNER_DATABASE } = env as unknown as { TEST_OWNER_DATABASE: string };
const owner = postgres(TEST_OWNER_DATABASE, { max: 1, prepare: false, fetch_types: false });

const STAGING = { ACTIVE_COURIERS: { HOUZS: ['SPX'] }, SIMULATED_COURIERS: ['SPX'] };
const KL = '8a2b4c6d-0000-4000-8000-000000000003';
const DO_1 = '6f1c2a3e-0000-4000-8000-000000000001';
const DO_2 = '6f1c2a3e-0000-4000-8000-000000000002';
const DO_3 = '6f1c2a3e-0000-4000-8000-000000000003';
const KEY = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const DETAILS = { returnWarehouseId: KL, weightG: 1500, lengthMm: 300, widthMm: 200, heightMm: 100, declaredValueSen: 11800 };
const NOT_YET = 'SPX has not confirmed this order yet. Please try again.';
const BEING_BOOKED = 'This parcel is being booked right now. Please check again in a moment.';

const problem = (status: number, error: string, message: string) => Response.json({ error, message }, { status });
const noAnswer = () => problem(500, 'load_failed', 'x');

interface ErpRules {
  lines: ((doIds: string[]) => Response) | null;
  confirm: ((doIds: string[]) => Response | null) | null;
  cancel: (() => Response | null) | null;
  drafts: (() => Response) | null;
  cannotShip: string | null;
}

const NO_RULES: ErpRules = { lines: null, confirm: null, cancel: null, drafts: null, cannotShip: null };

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
      const answer = current.confirm?.(doIds) ?? null;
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
  const response = await app.request(`/api/tms${path}`, init, { ...env, ...STAGING, ...options.erp.bindings, ...options.settings });
  const text = await response.text();
  expect(text.toUpperCase()).not.toContain('FAKE');
  return { status: response.status, json: JSON.parse(text) as Record<string, unknown> };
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
}

async function book(erp: Erp, doIds: string[], details: object | null = null): Promise<Result[]> {
  const body = { courier: 'SPX', pickupSlot: await firstSlot(), parcels: doIds.map((doId) => ({ doId, details })) };
  const { status, json } = await call('POST', '/parcels/book', { erp, body });
  expect(status).toBe(200);
  return json['parcels'] as Result[];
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

async function addUncertain(id: string, attempt: { secondsAgo: number; answered: boolean }): Promise<void> {
  const orderRef = `DO-${id.slice(-1)}`;
  await addDraft(id, { courier_code: 'FAKE', courier_order_ref: orderRef });
  await owner`
    INSERT INTO tms.courier_create_attempts (company_id, delivery_order_id, courier_code, order_ref, attempted_by, outcome, error_message, created_at)
    VALUES (1, ${id}, 'FAKE', ${orderRef}, 42, 'NOT_SURE', ${attempt.answered ? 'x' : null}, now() - make_interval(secs => ${attempt.secondsAgo}))`;
}

const addCourierOrder = (orderRef: string, statusCode: string) => owner`
  INSERT INTO tms.fake_courier_orders (company_id, order_ref, tracking_no, recipient_postcode, weight_g, billed_weight_g, history)
  VALUES (1, ${orderRef}, 'TEST000000000009', '50000', 1500, 1500, ${owner.json([{ statusCode, occurredAt: '2026-12-23T01:00:00.000Z' }])})`;

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await owner`TRUNCATE scm.delivery_orders, tms.courier_settings, tms.courier_create_attempts, tms.fake_courier_orders`;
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
    expect(result).toEqual({ doId: DO_1, doNumber: 'DO-1', result: 'BOOKED', trackingNo: expect.stringMatching(/^TEST\d{12}$/) as unknown, feeEstimateSen: 950, error: null });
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
    const results = await Promise.all([bookOne(erpWith({}), DO_1), bookOne(erpWith({}), DO_1)]);
    expect(results.some(({ result }) => result === 'BOOKED')).toBe(true);
    expect(results.every(({ result }) => ['BOOKED', 'NOT_CONFIRMED'].includes(result))).toBe(true);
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

  it('sends nothing when the ERP cannot say what is in the parcel', async () => {
    await addDraft(DO_1, {});
    const body = { courier: 'SPX', pickupSlot: await firstSlot(), parcels: [{ doId: DO_1, details: null }] };
    const { status, json } = await call('POST', '/parcels/book', { erp: erpWith({ lines: noAnswer }), body });
    expect([status, json['error']]).toEqual([503, 'erp_unavailable']);
    expect(await attempts()).toHaveLength(0);
  });

  it.each<[string, { secondsAgo: number; answered: boolean }, string]>([
    ['an order the courier may still show', { secondsAgo: 20, answered: true }, NOT_YET],
    ['an order another request is sending', { secondsAgo: 120, answered: false }, BEING_BOOKED],
  ])('keeps the DO locked for %s', async (_label, attempt, message) => {
    await addUncertain(DO_1, attempt);
    expect(await bookOne(erpWith({}), DO_1)).toMatchObject({ result: 'NOT_CONFIRMED', error: { message } });
    expect(await savedDo(DO_1)).toMatchObject({ courier_order_ref: 'DO-1', courier_tracking_no: null });
    expect(await courierOrders()).toHaveLength(0);
  });

  it.each<[string, { secondsAgo: number; answered: boolean }]>([
    ['the courier surely has no order', { secondsAgo: 90, answered: true }],
    ['the earlier request was cut off', { secondsAgo: 400, answered: false }],
  ])('books again when %s', async (_label, attempt) => {
    await addUncertain(DO_1, attempt);
    expect(await bookOne(erpWith({}), DO_1)).toMatchObject({ result: 'BOOKED' });
    expect(await courierOrders()).toHaveLength(1);
  });

  it('takes over an order the courier has, and does not book a second one', async () => {
    await addUncertain(DO_1, { secondsAgo: 20, answered: true });
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    expect(await bookOne(erpWith({}), DO_1)).toMatchObject({ result: 'BOOKED', trackingNo: 'TEST000000000009' });
    expect(await courierOrders()).toHaveLength(1);
    expect(await attempts()).toMatchObject([{ outcome: 'OK' }]);
  });

  it('cancels the DO when the courier has the order as cancelled', async () => {
    await addUncertain(DO_1, { secondsAgo: 20, answered: true });
    await addCourierOrder('DO-1', 'CANCELLED');
    expect(await bookOne(erpWith({}), DO_1)).toMatchObject({ result: 'CANCELLED', error: { message: 'The courier order was cancelled. Make a new parcel.' } });
    expect(await savedDo(DO_1)).toMatchObject({ status: 'CANCELLED', courier_status: 'CANCELLED' });
  });

  it('keeps the tracking number when the ERP does not answer, and repeats only the ERP step', async () => {
    await addDraft(DO_1, {});
    const erp = erpWith({ confirm: noAnswer });
    const pending = await bookOne(erp, DO_1);
    expect(pending).toMatchObject({ result: 'ERP_PENDING', error: { kind: 'SYSTEM', message: 'SPX has this order, but the ERP is not updated yet. Please try again.' } });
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
    expect(await bookOne(erp, DO_1)).toMatchObject({ result: 'ERP_PENDING', error: { message: `${gone} The courier order is cancelled, but the ERP is not updated yet. Please try again.` } });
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
});
