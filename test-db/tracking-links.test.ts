import { createExecutionContext, createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { ErpInternalEntrypoint } from '../src/index';
import { COMPANY_2990 } from '../test/auth/passes';
import { DO_1, DO_2, DO_3, HYPERDRIVE, STAGING, WATCHED, addDraft, call, erpWith, noAnswer, owner, queue, resetTables, type ErpRules } from './booking-helpers';

const KEY = 'test-only-erp-key';
const SO = 'HC-SO-2612-107';
const OTHER_SO = 'HC-SO-2612-111';
const ON = { CONNECT_URL: 'https://connect.test', CONNECT_KEY: 'test-key', TRACKING_PAGE_URL: 'https://erp.test/portal/delivery' };
const ON_THE_WAY = { status: 'IN_TRANSIT', courier_code: 'SPX', courier_status: 'IN_TRANSIT', courier_status_code: '2001', courier_status_at: '2026-12-20T01:00:00Z' };
const COMPANIES = [WATCHED, { ...COMPANY_2990, doNumberStart: '2990-' }];

interface Sent {
  requestId: string;
  automation: string;
  phone: string;
  name: string;
  attributes: Record<string, string>;
}

const sent: Sent[] = [];
let answer: (one: Sent) => Response | Promise<Response>;
const took = () => Response.json({ ok: true, sends: [{ ok: true, messageId: 'wamid.1', text: 'Hi' }] });
const refused = () => Response.json({ ok: true, sends: [{ ok: false, messageId: null, text: null, reason: 'Number is not on WhatsApp' }] });
const down = () => Promise.reject(new Error('connection lost'));

const linesOf =
  (sosOf: Record<string, string[]>): ErpRules['lines'] =>
  (doIds) =>
    Response.json({ deliveryOrders: doIds.map((doId) => ({ doId, soNumbers: sosOf[doId] ?? [SO], cannotShip: null, lines: [] })) });
const addParcel = (id: string, columns: object = {}) => addDraft(id, { ...ON_THE_WAY, courier_order_ref: `DO-${id.slice(-1)}`, courier_tracking_no: `SPXMY00000000000${id.slice(-1)}`, ...columns });
const runTimer = async ({ settings = ON, lines = linesOf({}) }: { settings?: object; lines?: ErpRules['lines'] } = {}) => {
  const erp = erpWith({ lines });
  await worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: new Date() }), { ...env, HYPERDRIVE, ...STAGING, COMPANIES: [WATCHED], BOOKING_QUEUE: queue, ...erp.bindings, ...settings });
  return erp;
};
const makeDue = () => owner`UPDATE tms.tracking_link_sends SET whatsapp_next_try_at = now() - interval '1 second' WHERE whatsapp_next_try_at IS NOT NULL`;
const change = (id: string, columns: object) => owner`UPDATE scm.delivery_orders SET ${owner(columns)} WHERE id = ${id}`;
const sends = () => owner`
  SELECT s.delivery_order_id AS id, l.so_doc_no AS so, s.whatsapp_status AS status, s.whatsapp_phone AS phone, s.whatsapp_error AS error, s.whatsapp_next_try_at IS NOT NULL AS waits
  FROM tms.tracking_link_sends s JOIN tms.tracking_links l ON l.id = s.tracking_link_id ORDER BY s.delivery_order_id, l.so_doc_no`;

const askTms = async (path: string, { body, key = KEY, companyId = '1' }: { body?: object; key?: string; companyId?: string } = {}) => {
  const init = { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${key}`, 'X-Company-Id': companyId }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
  const response = await new ErpInternalEntrypoint(createExecutionContext(), { HYPERDRIVE, ERP_SERVICE_TOKEN: KEY, COMPANIES }).fetch(new Request(`http://tms.internal/internal/erp${path}`, init));
  return { status: response.status, json: await response.json<Record<string, unknown>>() };
};
const linkOf = async (soNumber: string, companyId = '1') => (await askTms('/tracking-links', { body: { soNumber }, companyId })).json['code'] as string;

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  sent.length = 0;
  answer = took;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const one = await new Request(input, init).json<Sent>();
    sent.push(one);
    return answer(one);
  });
  await resetTables();
  await owner`INSERT INTO tms.settings (company_id, last_status_check_at) VALUES (1, now())`;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the tracking link to the customer (D21)', () => {
  it('goes out once after the courier collected the parcel, and leads to the SO', async () => {
    await addParcel(DO_1);
    await runTimer();
    await makeDue();
    const again = await runTimer();
    const code = await linkOf(SO);
    expect(code).toMatch(/^[\w-]{22}$/);
    expect(sent).toEqual([
      {
        requestId: expect.any(String) as string,
        automation: 'Courier Tracking Link',
        phone: '60123456789',
        name: 'Test Customer',
        attributes: { company_code: 'HOUZS', customer_name: 'Test Customer', courier: 'SPX', order_no: SO, tracking_link: `https://erp.test/portal/delivery/${code}`, sender_name: 'Houzs KL' },
      },
    ]);
    expect(await sends()).toMatchObject([{ so: SO, status: 'SENT', phone: '60123456789', waits: false }]);
    expect(again.pathsCalled()).toEqual([]);
  });

  it.each([
    ['is only booked', { status: 'LOADED', courier_status: 'BOOKED' }],
    ['is packed', { status: 'LOADED', courier_status: 'PACKED' }],
    ['is in trouble', { courier_status: 'PROBLEM', courier_status_code: '3001' }],
    ['is delivered', { status: 'DELIVERED', courier_status: 'DELIVERED' }],
    ['is on a cancelled DO', { status: 'CANCELLED' }],
    ['goes by lorry', { delivery_type: 'LORRY' }],
  ])('does not go out for a parcel that %s', async (_label, columns) => {
    await addParcel(DO_1, columns);
    await runTimer();
    expect([sent, await sends()]).toEqual([[], []]);
  });

  it('goes out once for an SO with two parcels, also when the second is collected later', async () => {
    await addParcel(DO_1);
    await addParcel(DO_2);
    await runTimer();
    await addParcel(DO_3);
    await runTimer();
    expect(sent).toHaveLength(1);
    expect(await sends()).toContainEqual(expect.objectContaining({ status: null, phone: null, waits: false }));
    expect((await sends()).every(({ waits }) => waits === false)).toBe(true);
  });

  it('sends each SO in one parcel its own link', async () => {
    await addParcel(DO_1);
    await runTimer({ lines: linesOf({ [DO_1]: [SO, OTHER_SO] }) });
    expect(new Set(sent.map(({ attributes }) => attributes['order_no']))).toEqual(new Set([SO, OTHER_SO]));
    expect(new Set(sent.map(({ attributes }) => attributes['tracking_link'])).size).toBe(2);
  });

  it('is tried again with the same request id and the number of now, until it is sent', async () => {
    await addParcel(DO_1);
    answer = refused;
    await runTimer();
    expect(await sends()).toMatchObject([{ status: 'FAILED', error: '200: Number is not on WhatsApp', waits: true }]);
    await change(DO_1, { phone: '013-555 0199' });
    await makeDue();
    answer = took;
    await runTimer();
    expect(sent.map(({ phone }) => phone)).toEqual(['60123456789', '60135550199']);
    expect(sent[1]?.requestId).toBe(sent[0]?.requestId);
    expect(await sends()).toMatchObject([{ status: 'SENT', error: null, waits: false }]);
  });

  it('is still sent for the other parcel when one is delivered, and no more when both are', async () => {
    await addParcel(DO_1);
    await addParcel(DO_2);
    answer = refused;
    await runTimer();
    await change(DO_1, { status: 'DELIVERED', courier_status: 'DELIVERED' });
    await makeDue();
    await runTimer();
    expect(sent).toHaveLength(2);
    await change(DO_2, { status: 'DELIVERED', courier_status: 'DELIVERED' });
    await makeDue();
    await runTimer();
    expect(sent).toHaveLength(2);
  });

  it('waits while the parcel is in trouble, and goes out when it moves again', async () => {
    await addParcel(DO_1);
    answer = refused;
    await runTimer();
    answer = took;
    await change(DO_1, { courier_status: 'PROBLEM', courier_status_code: '3001' });
    await makeDue();
    await runTimer();
    expect(sent).toHaveLength(1);
    await change(DO_1, { courier_status: 'IN_TRANSIT' });
    await runTimer();
    expect(sent).toHaveLength(2);
  });

  it('says why when the DO has no phone number', async () => {
    await addParcel(DO_1, { phone: null });
    await runTimer();
    expect(sent).toEqual([]);
    expect(await sends()).toMatchObject([{ status: 'FAILED', error: 'The DO has no phone number.', waits: true }]);
  });

  it('stops the run when Connect is down', async () => {
    await addParcel(DO_1);
    await addParcel(DO_2);
    answer = down;
    await runTimer({ lines: linesOf({ [DO_2]: [OTHER_SO] }) });
    expect(sent).toHaveLength(1);
  });

  it('asks the ERP again in the next run when it gave no answer', async () => {
    await addParcel(DO_1);
    await runTimer({ lines: noAnswer });
    expect(await sends()).toEqual([]);
    await runTimer();
    expect(sent).toHaveLength(1);
  });

  it('still reaches the other customers when the ERP cannot answer for one DO', async () => {
    const otherDos = Array.from({ length: 7 }, (_unused, index) => `00000000-0000-4000-8000-0000000009${String(index + 10)}`);
    await addParcel(DO_1);
    for (const id of otherDos) await addParcel(id, { do_number: `DO-${id.slice(-2)}`, courier_order_ref: `DO-${id.slice(-2)}`, courier_tracking_no: `SPXMY0000000000${id.slice(-2)}` });
    const lines: ErpRules['lines'] = (doIds) =>
      doIds.includes(DO_1)
        ? Response.json({ error: 'load_failed', message: 'DO-1 has no SO or no sending warehouse' }, { status: 500 })
        : Response.json({ deliveryOrders: doIds.map((doId) => ({ doId, soNumbers: [`HC-SO-2612-1${doId.slice(-2)}`], cannotShip: null, lines: [] })) });
    let last = 0;
    for (const step of [1, -1, 1, -1, 1, -1]) {
      vi.spyOn(Math, 'random').mockImplementation(() => (last += step));
      await runTimer({ lines });
    }
    expect(new Set(sent.map(({ attributes }) => attributes['order_no'])).size).toBe(otherDos.length);
  });

  it('is not sent again after it was revoked', async () => {
    await addParcel(DO_1);
    await runTimer();
    await owner`UPDATE tms.tracking_links SET revoked_at = now()`;
    await addParcel(DO_2);
    await runTimer();
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['the page has no address', { TRACKING_PAGE_URL: undefined }],
    ['the address of the page is not https', { TRACKING_PAGE_URL: 'http://erp.test' }],
    ['Connect has no key', { CONNECT_KEY: undefined }],
  ])('sends nothing while %s, and catches up later', async (_label, off) => {
    await addParcel(DO_1);
    await runTimer({ settings: { ...ON, ...off } });
    expect([sent, await sends()]).toEqual([[], []]);
    await runTimer();
    expect(sent).toHaveLength(1);
  });
});

describe("/internal/erp/tracking-links, for the ERP's server only (D21)", () => {
  it('gives an SO the same link every time, and says whose link it is', async () => {
    const code = await linkOf(SO);
    expect(await linkOf(SO.toLowerCase())).toBe(code);
    expect(await linkOf(OTHER_SO)).not.toBe(code);
    expect(await askTms(`/tracking-links?code=${code}`)).toEqual({ status: 200, json: { companyId: 1, soNumber: SO } });
  });

  it('gives one link to two that ask at the same moment', async () => {
    const codes = await Promise.all([linkOf(SO), linkOf(SO), linkOf(SO)]);
    expect(new Set(codes).size).toBe(1);
  });

  it('gives no link for a company that the TMS does not work for, because the link would not open', async () => {
    const answer = await askTms('/tracking-links', { body: { soNumber: SO }, companyId: '3' });
    expect(answer).toMatchObject({ status: 400, json: { error: 'invalid_query' } });
    expect(await owner`SELECT id FROM tms.tracking_links`).toEqual([]);
  });

  it('finds the company from the code', async () => {
    const code = await linkOf(SO, '2');
    expect((await askTms(`/tracking-links?code=${code}`)).json).toEqual({ companyId: 2, soNumber: SO });
  });

  it('does not know a wrong or a revoked code, and gives a new one after that', async () => {
    const code = await linkOf(SO);
    await owner`UPDATE tms.tracking_links SET revoked_at = now()`;
    for (const path of [`/tracking-links?code=${code}`, '/tracking-links?code=x', '/tracking-links']) {
      expect(await askTms(path)).toMatchObject({ status: 404, json: { error: 'unknown_link' } });
    }
    expect(await linkOf(SO)).not.toBe(code);
  });

  it('refuses a wrong key, and a body without an SO number', async () => {
    expect((await askTms('/tracking-links?code=x', { key: 'wrong' })).status).toBe(401);
    expect((await askTms('/tracking-links', { key: 'wrong', body: { soNumber: SO } })).status).toBe(401);
    for (const body of [{}, { soNumber: 'SO' }, { soNumber: 7 }]) expect((await askTms('/tracking-links', { body })).json).toMatchObject({ error: 'invalid_body' });
    expect((await askTms('/tracking-links', { body: { soNumber: SO }, companyId: 'x' })).status).toBe(400);
  });
});

describe('POST /api/tms/test/tracking-links, for testers on staging (D21)', () => {
  const links = () => owner`SELECT company_id, so_doc_no FROM tms.tracking_links`;
  const ask = (soNumber: unknown, { settings = {}, ...more }: { settings?: object; companyId?: number; capabilities?: string[] } = {}) =>
    call('POST', '/test/tracking-links', { erp: erpWith({}), body: { soNumber }, settings: { COMPANIES: [WATCHED], ...ON, ...settings }, ...more });

  it('gives the same code as the ERP gets, which opens the page of that SO, and sends no message', async () => {
    const { status, json } = await ask(SO.toLowerCase());
    expect([status, json]).toEqual([200, { soNumber: SO, code: await linkOf(SO) }]);
    expect(await askTms(`/tracking-links?code=${json['code'] as string}`)).toEqual({ status: 200, json: { companyId: 1, soNumber: SO } });
    expect((await ask(SO)).json).toEqual(json);
    expect([sent, await sends()]).toEqual([[], []]);
  });

  it('answers 404 to everyone where no courier is simulated, as in production, and makes no link', async () => {
    for (const capabilities of [['scm.access', 'scm.do.courier_manage'], ['*']]) {
      expect(await ask(SO, { capabilities, settings: { SIMULATED_COURIERS: [] } })).toMatchObject({ status: 404, json: { error: 'not_found' } });
    }
    expect(await links()).toEqual([]);
  });

  it('needs Courier manage', async () => {
    expect((await ask(SO, { capabilities: ['scm.access', 'scm.do.courier_view'] })).status).toBe(403);
    expect(await links()).toEqual([]);
  });

  it('gives no link for a company that the TMS does not work for, because the link would not open', async () => {
    expect(await ask(SO, { companyId: COMPANY_2990.id })).toMatchObject({ status: 400, json: { error: 'invalid_query' } });
    expect(await links()).toEqual([]);
  });

  it.each([['SO'], [7], [null], [undefined]])('answers 400 to the SO number %s', async (soNumber) => {
    expect(await ask(soNumber)).toMatchObject({ status: 400, json: { error: 'invalid_body' } });
    expect(await links()).toEqual([]);
  });
});
