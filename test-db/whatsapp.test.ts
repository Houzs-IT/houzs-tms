import { createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { DO_1, DO_2, HYPERDRIVE, KL, PG, STAGING, WATCHED, addDraft, call, erpWith, owner, queue, resetTables } from './booking-helpers';

const CONNECT = { CONNECT_URL: 'https://connect.test', CONNECT_KEY: 'test-key' };
const SPX_NO = 'SPXMY000000000001';
const BOOKED = {
  status: 'LOADED',
  courier_code: 'SPX',
  courier_order_ref: 'DO-1',
  courier_tracking_no: SPX_NO,
  courier_status: 'BOOKED',
  courier_status_code: '1001',
  courier_status_at: '2026-12-20T01:00:00Z',
  courier_pickup_slot_start: '2026-12-16T01:00:00Z',
  courier_pickup_slot_end: '2026-12-16T04:00:00Z',
  so_doc_no: 'SO-1',
};
const NOT_SENT_YET = { message: 'WhatsApp not sent yet. The TMS keeps trying until SPX collects the parcel.', sentText: null };

const withoutSeparators = (value: unknown) => JSON.stringify(value).replaceAll(/[\s-]/g, '');
const ID_LIKE_A_PHONE = '00000000-0000-4000-8000-923c34520000';

interface Sent {
  url: string;
  key: string | null;
  body: { requestId: string; phone: string; name: string; automation: string; attributes: Record<string, string> };
}

const sent: Sent[] = [];
let answer: (request: Sent) => Response | Promise<Response>;
let redirects: (string | undefined)[] = [];
const took = () => Response.json({ ok: true, sends: [{ ok: true, messageId: 'wamid.1', text: 'Hi, 1 parcel is ready.' }] });
const refused = () => Response.json({ ok: true, sends: [{ ok: false, messageId: null, text: null, reason: 'Number is not on WhatsApp' }] });
const down = () => Promise.reject(new Error('connection lost'));

const scan = (more: { settings?: object; warehouseId?: string; trackingNo?: string } = {}) =>
  call('POST', '/parcels/scan', { erp: erpWith({}), body: { trackingNo: more.trackingNo ?? SPX_NO, warehouseId: more.warehouseId ?? KL }, settings: { ...CONNECT, ...more.settings } });
const runTimer = (settings: object = CONNECT) =>
  worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: new Date() }), { ...env, HYPERDRIVE, ...STAGING, COMPANIES: [WATCHED], BOOKING_QUEUE: queue, ...erpWith({}).bindings, ...settings });
const logs = () => owner`SELECT whatsapp_phone, whatsapp_message_id, whatsapp_status, whatsapp_error, whatsapp_sent_at, whatsapp_next_try_at FROM tms.courier_scan_log ORDER BY created_at`;
const makeDue = () => owner`UPDATE tms.courier_scan_log SET whatsapp_next_try_at = now() - interval '1 second' WHERE whatsapp_next_try_at IS NOT NULL`;
const setDeliveryMan = (phone: string | null) => owner`UPDATE tms.courier_settings SET delivery_man_name = ${phone === null ? null : 'Test Rider'}, delivery_man_phone = ${phone}`;
const WAITING = { whatsapp_status: 'FAILED', whatsapp_sent_at: null, whatsapp_next_try_at: expect.any(Date) as Date };
const SENT = { whatsapp_status: 'SENT', whatsapp_message_id: 'wamid.1', whatsapp_sent_at: expect.any(Date) as Date, whatsapp_next_try_at: null, whatsapp_error: null };

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  sent.length = 0;
  redirects = [];
  answer = took;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const one: Sent = { url: request.url, key: request.headers.get('x-connect-key'), body: await request.json() };
    sent.push(one);
    redirects.push(init?.redirect);
    return answer(one);
  });
  await resetTables();
  await owner`INSERT INTO tms.settings (company_id, last_status_check_at) VALUES (1, now())`;
  await setDeliveryMan('012-555 0144');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the WhatsApp to the delivery man on a scan (D18)', () => {
  it('sends one, shows when and what, and writes down the number', async () => {
    await addDraft(DO_1, BOOKED);
    const { json } = await scan();
    expect(json).toMatchObject({ result: 'PACKED', whatsapp: { sentText: 'Hi, 1 parcel is ready.' }, parcel: { whatsapp: { status: 'SENT', sentAt: expect.any(String) as string } } });
    expect((json['whatsapp'] as { message: string }).message).toMatch(/^WhatsApp sent to the SPX delivery man at \d\d:\d\d\.$/);
    expect(sent).toMatchObject([
      {
        url: 'https://connect.test/api/webhooks/erp',
        key: 'test-key',
        body: {
          phone: '60125550144',
          name: 'Test Rider',
          automation: 'Courier Parcel Packed',
          attributes: { company_code: 'HOUZS', courier: 'SPX', sender_name: 'Houzs KL', pickup_address: '1 Jalan Ujian, 40000', pickup_time: 'Wed 16 Dec, 09:00 - 12:00', tracking_no: SPX_NO, order_no: 'SO-1' },
        },
      },
    ]);
    expect(await logs()).toMatchObject([{ ...SENT, whatsapp_phone: '60125550144' }]);
    const { json: list } = await call('GET', '/parcels/to-pack', { erp: erpWith({}) });
    expect(list['packed']).toMatchObject([{ whatsapp: { status: 'SENT' } }]);
  });

  it('never shows the number or the customer to the wrong side', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(ID_LIKE_A_PHONE);
    await addDraft(DO_1, BOOKED);
    expect(withoutSeparators((await scan()).json)).not.toContain('5550144');
    expect(sent[0]?.body.requestId).toBe(ID_LIKE_A_PHONE);
    for (const secret of ['Test Customer', 'Jalan Contoh']) expect(JSON.stringify(sent[0]?.body)).not.toContain(secret);
    expect(withoutSeparators(sent[0]?.body)).not.toContain('3456789');
  });

  it('sends no second one when the parcel is scanned again, sent or not', async () => {
    await addDraft(DO_1, BOOKED);
    answer = refused;
    await scan();
    answer = took;
    expect((await scan()).json).toMatchObject({ result: 'ALREADY_PACKED', whatsapp: null, parcel: { whatsapp: { status: 'FAILED', sentAt: null } } });
    expect(sent).toHaveLength(1);
  });

  it('tells the warehouse where SPX collects it, not the one that scanned it', async () => {
    await addDraft(DO_1, { ...BOOKED, warehouse_id: PG });
    await owner`
      INSERT INTO tms.courier_settings (company_id, warehouse_id, sender_name, sender_phone, sender_address, sender_postcode, delivery_man_name, delivery_man_phone)
      VALUES (1, ${PG}, 'Houzs PG', '04-1234567', '2 Jalan Ujian', '10000', 'Other Rider', '013-555 0199')`;
    await scan({ warehouseId: KL });
    expect(sent.map(({ body }) => body.phone)).toEqual(['60135550199']);
  });

  it.each([
    ['no delivery man', null, {}],
    ['no Connect address', '012-555 0144', { CONNECT_URL: undefined }],
    ['no Connect key', '012-555 0144', { CONNECT_KEY: undefined }],
    ['an empty Connect key', '012-555 0144', { CONNECT_KEY: '' }],
    ['an address that is not https', '012-555 0144', { CONNECT_URL: 'http://connect.test' }],
  ])('packs and sends nothing, now or later, with %s', async (_label, phone, settings) => {
    await setDeliveryMan(phone);
    await addDraft(DO_1, BOOKED);
    expect((await scan({ settings })).json).toMatchObject({ result: 'PACKED', whatsapp: null, parcel: { whatsapp: null } });
    await setDeliveryMan('012-555 0144');
    await makeDue();
    await runTimer();
    expect([sent, await logs()]).toMatchObject([[], [{ whatsapp_status: null, whatsapp_next_try_at: null }]]);
  });

  it.each([
    ['WhatsApp refuses it', refused, 'Number is not on WhatsApp'],
    ['Connect is down', down, 'connection lost'],
    ['Connect does not take the key', () => Response.json({ ok: false, error: 'unauthorized' }, { status: 401 }), '401: unauthorized'],
    ['Connect only says ok', () => Response.json({ ok: true, triggered: ['Courier Parcel Packed'], runs: ['1'] }), 'did not say'],
    ['Connect does not know what became of it', () => Response.json({ ok: true, sends: [{ ok: null, messageId: 'wamid.1' }] }), 'did not say'],
    ['Connect sends it to another address', () => new Response(null, { status: 302, headers: { Location: 'https://other.test' } }), 'did not say'],
    ['the answer is not JSON', () => new Response('<html>', { status: 200 }), 'did not say'],
  ])('packs it and says the WhatsApp is not sent yet when %s', async (_label, reply, reason) => {
    answer = reply;
    await addDraft(DO_1, BOOKED);
    expect((await scan()).json).toMatchObject({ result: 'PACKED', whatsapp: NOT_SENT_YET, parcel: { status: 'PACKED', whatsapp: { status: 'FAILED', sentAt: null } } });
    expect(await logs()).toMatchObject([{ ...WAITING, whatsapp_error: expect.stringContaining(reason) as string }]);
    expect(redirects).toEqual(['manual']);
  });
});

describe('the timer sends what was not sent (owner, 2026-12-28)', () => {
  const failedScan = async (columns: object = {}) => {
    await addDraft(DO_1, BOOKED);
    answer = refused;
    await scan();
    answer = took;
    if (Object.keys(columns).length > 0) await owner`UPDATE scm.delivery_orders SET ${owner(columns)} WHERE id = ${DO_1}`;
    await makeDue();
  };

  it('sends it with the same request id, also after the pickup time, and then never again', async () => {
    await failedScan();
    await runTimer();
    await makeDue();
    await runTimer();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.body.requestId).toBe(sent[0]?.body.requestId);
    expect(await logs()).toMatchObject([SENT]);
  });

  it('keeps trying while it fails, and uses the number of now', async () => {
    await failedScan();
    answer = refused;
    await runTimer();
    expect(await logs()).toMatchObject([WAITING]);
    await setDeliveryMan('013-555 0199');
    await makeDue();
    answer = took;
    await runTimer();
    expect(sent.map(({ body }) => body.phone)).toEqual(['60125550144', '60125550144', '60135550199']);
    expect(await logs()).toMatchObject([{ ...SENT, whatsapp_phone: '60135550199' }]);
  });

  it.each([
    ['SPX collected it', { courier_status: 'IN_TRANSIT', courier_status_code: '2001' }],
    ['its courier order is cancelled', { courier_status: 'CANCELLED' }],
    ['its DO is cancelled', { status: 'CANCELLED' }],
  ])('stops for good when %s', async (_label, columns) => {
    await failedScan(columns);
    await runTimer();
    expect(sent).toHaveLength(1);
    expect(await logs()).toMatchObject([{ whatsapp_status: 'FAILED', whatsapp_next_try_at: null }]);
  });

  it('waits while staff asked to cancel and SPX has not answered', async () => {
    await failedScan({ courier_cancel_reason: 'Customer changed the address' });
    await runTimer();
    expect([sent.length, await logs()]).toMatchObject([1, [WAITING]]);
  });

  it('still sends after a failed pickup', async () => {
    await failedScan({ courier_status: 'PROBLEM', courier_status_code: '5001' });
    await runTimer();
    expect(await logs()).toMatchObject([SENT]);
  });

  it('leaves a try that a scan has right now', async () => {
    await addDraft(DO_1, BOOKED);
    answer = refused;
    await scan();
    await runTimer();
    expect(sent).toHaveLength(1);
  });

  it('sends once when two runs meet', async () => {
    await failedScan();
    await Promise.all([runTimer(), runTimer()]);
    expect(sent).toHaveLength(2);
  });

  it('asks Connect once in a run when it is down, and keeps both for later', async () => {
    await failedScan();
    await addDraft(DO_2, { ...BOOKED, courier_order_ref: 'DO-2', courier_tracking_no: 'SPXMY000000000002' });
    answer = down;
    await scan({ trackingNo: 'SPXMY000000000002' });
    await makeDue();
    sent.length = 0;
    await runTimer();
    expect(sent).toHaveLength(1);
    expect(await logs()).toMatchObject([WAITING, WAITING]);
  });

  const addSecond = async () => {
    await addDraft(DO_2, { ...BOOKED, courier_order_ref: 'DO-2', courier_tracking_no: 'SPXMY000000000002' });
    answer = refused;
    await scan({ trackingNo: 'SPXMY000000000002' });
    await makeDue();
    sent.length = 0;
  };

  it('never lets one message that always fails keep the others waiting for good', async () => {
    await failedScan();
    await addSecond();
    answer = ({ body }) => (body.attributes['tracking_no'] === SPX_NO ? new Response('', { status: 500 }) : took());
    let next = 1;
    vi.spyOn(Math, 'random').mockImplementation(() => (next /= 2));
    await runTimer();
    expect(await logs()).toMatchObject([WAITING, SENT]);
  });

  it('looks at each parcel again just before it sends', async () => {
    await failedScan();
    await addSecond();
    answer = async () => {
      await owner`UPDATE scm.delivery_orders SET status = 'CANCELLED'`;
      return took();
    };
    await runTimer();
    expect(sent).toHaveLength(1);
    expect((await logs()).filter((log) => log['whatsapp_next_try_at'] !== null)).toEqual([]);
  });

  it('sends nothing while Connect is switched off, and goes on when it is back', async () => {
    await failedScan();
    await runTimer({});
    expect(sent).toHaveLength(1);
    await runTimer();
    expect(await logs()).toMatchObject([SENT]);
  });

  it('leaves the messages of another company alone', async () => {
    await failedScan();
    await owner`UPDATE tms.courier_scan_log SET company_id = 2`;
    await runTimer();
    expect(sent).toHaveLength(1);
  });
});
