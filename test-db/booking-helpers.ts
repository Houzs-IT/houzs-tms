import { createExecutionContext, createMessageBatch, getQueueResult } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import postgres, { type JSONValue } from 'postgres';
import { expect } from 'vitest';
import type { BookingMessage } from '../src/booking/jobs';
import worker, { app } from '../src/index';
import { COMPANY_2990, HOUZS, LOGIN_TOKEN, operationsClaims, signedPass } from '../test/auth/passes';
import { CONTRACT_DRAFTS, fakeErp } from '../test/erp/fake-erp';

const { TEST_OWNER_DATABASE } = env as unknown as { TEST_OWNER_DATABASE: string };
export const { HYPERDRIVE } = env as unknown as { HYPERDRIVE: { connectionString: string } };
export const owner = postgres(TEST_OWNER_DATABASE, { max: 1, prepare: false, fetch_types: false });

export const STAGING = { ACTIVE_COURIERS: { HOUZS: ['SPX'] }, SIMULATED_COURIERS: ['SPX'] };
/** The company the timer and the webhook work for. */
export const WATCHED = { ...HOUZS, doNumberStart: 'HC-' };
export const KL = '8a2b4c6d-0000-4000-8000-000000000003';
export const PG = '8a2b4c6d-0000-4000-8000-000000000004';
export const ERP_WAREHOUSES = [
  { id: KL, code: 'KL', name: 'KL Warehouse', isActive: true },
  { id: PG, code: 'PG', name: 'PG Warehouse', isActive: true },
  { id: '8a2b4c6d-0000-4000-8000-000000000005', code: 'OLD', name: 'Old Warehouse', isActive: false },
];
export const DO_1 = '6f1c2a3e-0000-4000-8000-000000000001';
export const DO_2 = '6f1c2a3e-0000-4000-8000-000000000002';
export const DO_3 = '6f1c2a3e-0000-4000-8000-000000000003';
export const KEY = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
export const DETAILS = { returnWarehouseId: KL, weightG: 1500, lengthMm: 300, widthMm: 200, heightMm: 100, declaredValueSen: 11800 };
export const NOT_YET = 'SPX has not confirmed this order yet. The TMS will check again by itself.';
export const BEING_BOOKED = 'This parcel is being booked right now. Please check again in a moment.';

export const problem = (status: number, error: string, message: string) => Response.json({ error, message }, { status });
export const noAnswer = () => problem(500, 'load_failed', 'x');

export interface ErpRules {
  lines: ((doIds: string[]) => Response) | null;
  confirm: ((doIds: string[]) => Response | null | Promise<Response | null>) | null;
  cancel: (() => Response | null | Promise<Response | null>) | null;
  shipped: (() => Response | null | Promise<null>) | null;
  drafts: (() => Response) | null;
  warehouses: (() => Response) | null;
  alert: ((alert: Record<string, unknown> | null) => Response | null | Promise<Response>) | null;
  cannotShip: string | null;
}

export const NO_RULES: ErpRules = { lines: null, confirm: null, cancel: null, shipped: null, drafts: null, warehouses: null, alert: null, cannotShip: null };

export function erpWith(rules: Partial<ErpRules>) {
  const calls: { path: string; body: unknown; key: string | null; actingUser: string | null }[] = [];
  const current = { ...NO_RULES, ...rules };
  const erp = fakeErp(async (request) => {
    const url = new URL(request.url);
    const path = url.pathname.replace('/internal/tms', '');
    const body = request.method === 'POST' ? await request.json<Record<string, unknown>>() : null;
    calls.push({ path, body, key: request.headers.get('Idempotency-Key'), actingUser: request.headers.get('X-Acting-User') });
    if (path === '/delivery-orders/lines') {
      const doIds = (url.searchParams.get('ids') ?? '').split(',');
      const cannotShip = current.cannotShip === null ? null : { error: 'over_remaining', message: current.cannotShip };
      const lines = [{ itemCode: 'PIL-1', description: 'Pillow', qty: 2 }];
      return current.lines?.(doIds) ?? Response.json({ deliveryOrders: doIds.map((doId) => ({ doId, soNumbers: ['SO-1'], cannotShip, lines })) });
    }
    if (path === '/warehouses') return current.warehouses?.() ?? Response.json({ warehouses: ERP_WAREHOUSES });
    if (path === '/delivery-orders/postage-drafts') return current.drafts?.() ?? Response.json(CONTRACT_DRAFTS, { status: 201 });
    if (path === '/delivery-orders/postage-confirmed') {
      const doIds = body?.['doIds'] as string[];
      const answer = (await current.confirm?.(doIds)) ?? null;
      if (answer !== null) return answer;
      await owner`UPDATE scm.delivery_orders SET status = 'LOADED' WHERE id IN ${owner(doIds)} AND status = 'DRAFT'`;
      return Response.json({ deliveryOrders: doIds.map((doId) => ({ doId, confirmed: true, refusal: null })) });
    }
    if (path.endsWith('/cancel')) {
      const answer = (await current.cancel?.()) ?? null;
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
    return (await current.alert?.(body)) ?? Response.json({ sent: true, alreadySent: false });
  });
  const pathsCalled = () => calls.map(({ path }) => path);
  const alerts = () => calls.filter(({ path }) => path === '/alerts').map(({ body }) => body);
  return { bindings: erp.bindings, calls, rules: current, pathsCalled, alerts };
}

export type Erp = ReturnType<typeof erpWith>;

export async function call(method: string, path: string, options: { erp: Erp; body?: unknown; companyId?: number; key?: string; settings?: object; capabilities?: string[] }) {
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

export const queued: BookingMessage[] = [];
export const queue = {
  send: (message: BookingMessage) => {
    queued.push(message);
    return Promise.resolve();
  },
};
export const fullQueue = { send: () => Promise.reject(new Error('over the daily limit')) };

export async function deliver(message: BookingMessage, erp: Erp, settings: object) {
  const batch = createMessageBatch<BookingMessage>('houzs-tms-booking', [{ id: message.jobId, timestamp: Date.now(), attempts: 1, body: message }]);
  await worker.queue(batch, { ...env, HYPERDRIVE, ...STAGING, ...erp.bindings, ...settings });
  return getQueueResult(batch, createExecutionContext());
}

/** The TMS beside the database, as its own service binding reaches it (D22). */
export function placedTms(erp: Erp) {
  const answers: number[] = [];
  const fetchPlaced = async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await app.request(new Request(input, init), undefined, { ...env, HYPERDRIVE, ...STAGING, BOOKING_QUEUE: queue, ...erp.bindings });
    answers.push(response.status);
    return response;
  };
  return { answers, settings: { SELF: { fetch: fetchPlaced } } };
}

export interface Slot {
  start: string;
  end: string;
}

export async function firstSlot(): Promise<Slot> {
  const { json } = await call('GET', '/couriers', { erp: erpWith({}) });
  const [slot] = (json['couriers'] as { pickupSlots: Slot[] }[])[0]?.pickupSlots ?? [];
  if (slot === undefined) throw new Error('no pickup slot');
  return slot;
}

export interface Result {
  doId: string;
  doNumber: string | null;
  result: string;
  trackingNo: string | null;
  feeEstimateSen: number | null;
  error: { kind: string; message: string } | null;
  note: string | null;
}

export interface Job {
  jobId: string;
  finishedAt: string | null;
  parcels: Result[];
}

export const FINISH_ONLY = { courier: null, pickupSlot: null };

export async function pressBook(erp: Erp, doIds: string[], options: { details: object | null; settings: object; newOrder?: object }) {
  const newOrder = options.newOrder ?? { courier: 'SPX', pickupSlot: await firstSlot() };
  const body = { ...newOrder, parcels: doIds.map((doId) => ({ doId, details: options.details })) };
  const { status, json } = await call('POST', '/parcels/book', { erp, body, settings: options.settings });
  return { status, job: json as unknown as Job };
}

export async function jobOf(jobId: string): Promise<Job> {
  const { status, json } = await call('GET', `/parcels/bookings/${jobId}`, { erp: erpWith({}) });
  expect(status).toBe(200);
  return json as unknown as Job;
}

export function messageOf({ jobId }: Job): BookingMessage {
  const message = queued.find((one) => one.jobId === jobId);
  if (message === undefined) throw new Error('nothing was queued');
  return message;
}

export async function finishOnly(erp: Erp, doIds: string[], settings: object): Promise<Result[]> {
  const { job } = await pressBook(erp, doIds, { details: null, settings, newOrder: FINISH_ONLY });
  await deliver(messageOf(job), erp, settings);
  return (await jobOf(job.jobId)).parcels;
}

export async function book(erp: Erp, doIds: string[], details: object | null = null, settings: object = {}): Promise<Result[]> {
  const { status, job } = await pressBook(erp, doIds, { details, settings });
  expect(status).toBe(202);
  await deliver(messageOf(job), erp, settings);
  const { finishedAt, parcels } = await jobOf(job.jobId);
  expect(finishedAt).not.toBeNull();
  return parcels;
}

export async function bookOne(erp: Erp, doId: string): Promise<Result> {
  const [result] = await book(erp, [doId]);
  if (result === undefined) throw new Error('no result');
  return result;
}

type DoColumns = Record<string, string | number | null>;

const draftRow = (id: string, columns: DoColumns) => ({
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
});

export const addDraft = (id: string, columns: DoColumns) => owner`INSERT INTO scm.delivery_orders ${owner(draftRow(id, columns))}`;

/** Adds this many DOs at once, numbered from 0, and answers their ids. */
export async function addManyDrafts(count: number, columnsOf: (n: number) => DoColumns): Promise<string[]> {
  const rows = Array.from({ length: count }, (_, n) => draftRow(`7f1c2a3e-0000-4000-8000-${String(n).padStart(12, '0')}`, { do_number: `DO-${String(n)}`, ...columnsOf(n) }));
  await owner`INSERT INTO scm.delivery_orders ${owner(rows)}`;
  return rows.map(({ id }) => id);
}

export async function savedDo(id: string) {
  const [row] = await owner`SELECT * FROM scm.delivery_orders WHERE id = ${id}`;
  if (row === undefined) throw new Error('no such DO');
  return row;
}

export const attempts = () => owner`SELECT * FROM tms.courier_create_attempts ORDER BY created_at`;
export const courierOrders = () => owner`SELECT * FROM tms.fake_courier_orders ORDER BY order_ref`;

export interface EarlierAttempt {
  secondsAgo: number;
  answeredSecondsAgo: number | null;
  request?: JSONValue;
}

export const addAttempt = (id: string, { secondsAgo, answeredSecondsAgo, request }: EarlierAttempt) => owner`
  INSERT INTO tms.courier_create_attempts (company_id, delivery_order_id, courier_code, order_ref, attempted_by, outcome, error_message, request, created_at, answered_at)
  VALUES (1, ${id}, 'FAKE', ${`DO-${id.slice(-1)}`}, 42, 'NOT_SURE', ${answeredSecondsAgo === null ? null : 'x'}, ${request === undefined ? null : owner.json(request)},
    now() - make_interval(secs => ${secondsAgo}), now() - make_interval(secs => ${answeredSecondsAgo}))`;

export async function addUncertain(id: string, attempt: EarlierAttempt, columns: Record<string, string | number | null> = {}): Promise<void> {
  await addDraft(id, { courier_code: 'FAKE', courier_order_ref: `DO-${id.slice(-1)}`, ...columns });
  await addAttempt(id, attempt);
}

export const TRACKING_NO = 'TEST000000000009';
export const MADE_AT = '2026-12-20T01:00:00.000Z';

export const addCourierOrder = (orderRef: string, ...statusCodes: string[]) => owner`
  INSERT INTO tms.fake_courier_orders (company_id, order_ref, tracking_no, recipient_postcode, weight_g, billed_weight_g, history)
  VALUES (1, ${orderRef}, ${TRACKING_NO}, '50000', 1500, 1500, ${owner.json(statusCodes.map((statusCode, day) => ({ statusCode, occurredAt: MADE_AT.replace('20T', `${String(20 + day)}T`) })))})`;

export async function resetTables(): Promise<void> {
  await owner`TRUNCATE scm.delivery_orders, tms.courier_settings, tms.courier_create_attempts, tms.fake_courier_orders, tms.courier_status_events, tms.booking_jobs, tms.parcel_turns, tms.courier_pushes, tms.courier_scan_log, tms.tracking_link_sends, tms.tracking_links, tms.fee_checks, tms.pickup_reminders, tms.courier_outages, tms.manual_pickups, tms.fake_courier_outages, tms.settings`;
  queued.length = 0;
  await owner`
    INSERT INTO tms.courier_settings (company_id, warehouse_id, sender_name, sender_phone, sender_address, sender_postcode)
    VALUES (1, ${KL}, 'Houzs KL', '03-12345678', '1 Jalan Ujian', '40000')`;
}
