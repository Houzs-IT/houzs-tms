import { createExecutionContext, createMessageBatch, getQueueResult } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { ErpInternalEntrypoint, app } from '../src/index';
import type { StatusMessage } from '../src/statuses/queue';
import { DO_1, DO_2, DO_3, HYPERDRIVE, STAGING, TRACKING_NO, addCourierOrder, addDraft, call, erpWith, owner, resetTables, savedDo, type Erp } from './booking-helpers';

const KEY = 'test-only-erp-key';
const SPX_NO = 'SPXMY000000000001';
const BOOKED = { status: 'LOADED', courier_code: 'SPX', courier_order_ref: 'DO-1', courier_tracking_no: SPX_NO, courier_status: 'BOOKED', courier_booked_at: '2026-12-20T01:00:00Z' };

const askTms = (ids: string, { key = `Bearer ${KEY}`, companyId = '1', settings = {} }: { key?: string; companyId?: string; settings?: object } = {}) => {
  const request = new Request(`http://tms.internal/internal/erp/parcel-steps?ids=${ids}`, { headers: { Authorization: key, 'X-Company-Id': companyId } });
  return new ErpInternalEntrypoint(createExecutionContext(), { HYPERDRIVE, ERP_SERVICE_TOKEN: KEY, COMPANIES: [], ...settings }).fetch(request);
};

const parcelsIn = async (response: Response) => {
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text.toUpperCase()).not.toContain('FAKE');
  return (JSON.parse(text) as { parcels: Record<string, unknown>[] }).parcels;
};

const addStep = (statusCode: string, status: string | null, occurredAt: string, trackingNo = SPX_NO, companyId = 1) => owner`
  INSERT INTO tms.courier_status_events (company_id, delivery_order_id, courier_code, tracking_no, status_code, courier_status, occurred_at, received_at, source, raw)
  VALUES (${companyId}, ${DO_1}, 'SPX', ${trackingNo}, ${statusCode}, ${status}, ${occurredAt}, now(), 'WEBHOOK', '{"secret":"raw"}')`;

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await resetTables();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /internal/erp/parcel-steps, for the ERP's server only (D10)", () => {
  it("gives the status, every step in order, the expected days, the tracking number and the courier's own page, and nothing about the customer", async () => {
    await addDraft(DO_1, { ...BOOKED, status: 'IN_TRANSIT', courier_status: 'PROBLEM', courier_status_code: '3001', courier_status_at: '2026-12-22T01:00:00Z', courier_eta_from: '2026-12-23', courier_eta_to: '2026-12-24', courier_tracking_url: 'https://spx.test/track' });
    await addStep('3001', 'PROBLEM', '2026-12-22T01:00:00Z');
    await addStep('2001', 'IN_TRANSIT', '2026-12-21T01:00:00Z');
    await addStep('2001', 'IN_TRANSIT', '2026-12-21T05:00:00Z');
    expect(await parcelsIn(await askTms(DO_1))).toEqual([
      {
        doId: DO_1,
        courier: 'SPX',
        trackingNo: SPX_NO,
        trackingUrl: 'https://spx.test/track',
        status: 'PROBLEM',
        statusLabel: 'On Hold',
        customerLabel: 'Delivery delayed. Our staff will contact you.',
        statusAt: '2026-12-22T01:00:00.000Z',
        bookedAt: '2026-12-20T01:00:00.000Z',
        expectedDelivery: { from: '2026-12-23', to: '2026-12-24' },
        steps: [
          { status: 'IN_TRANSIT', statusLabel: 'In Transit', customerLabel: 'On the way', at: '2026-12-21T01:00:00.000Z' },
          { status: 'IN_TRANSIT', statusLabel: 'In Transit', customerLabel: 'On the way', at: '2026-12-21T05:00:00.000Z' },
          { status: 'PROBLEM', statusLabel: 'On Hold', customerLabel: 'Delivery delayed. Our staff will contact you.', at: '2026-12-22T01:00:00.000Z' },
        ],
      },
    ]);
  });

  it('leaves out a step nobody knows the meaning of, and the steps of another order', async () => {
    await addDraft(DO_1, BOOKED);
    await addStep('9876', null, '2026-12-21T01:00:00Z');
    await addStep('2001', 'IN_TRANSIT', '2026-12-21T01:00:00Z', 'SPXMY000000000002');
    expect(await parcelsIn(await askTms(DO_1))).toMatchObject([{ status: 'BOOKED', statusLabel: 'Pending Pickup', statusAt: null, trackingUrl: null, expectedDelivery: null, steps: [] }]);
  });

  it('gives the pickup that staff marked only until the courier says itself that it has the parcel (D19)', async () => {
    await addDraft(DO_1, { ...BOOKED, status: 'IN_TRANSIT', courier_status: 'IN_TRANSIT' });
    const times = async () => (await parcelsIn(await askTms(DO_1))).map(({ steps }) => (steps as { at: string }[]).map(({ at }) => at));
    await addStep('1001', 'BOOKED', '2026-12-20T01:00:00Z');
    await addStep('MARKED_BY_STAFF', 'IN_TRANSIT', '2026-12-22T07:00:00Z');
    expect(await times()).toEqual([['2026-12-20T01:00:00.000Z', '2026-12-22T07:00:00.000Z']]);
    await addStep('2001', 'IN_TRANSIT', '2026-12-22T00:00:00Z');
    await addStep('4001', 'DELIVERED', '2026-12-22T05:00:00Z');
    expect(await times()).toEqual([['2026-12-20T01:00:00.000Z', '2026-12-22T00:00:00.000Z', '2026-12-22T05:00:00.000Z']]);
  });

  it('leaves out a DO of another company, one without a tracking number, one that is no parcel and one that does not exist', async () => {
    await addDraft(DO_1, { ...BOOKED, company_id: 2 });
    await addDraft(DO_2, { courier_code: 'SPX', courier_order_ref: 'DO-2' });
    await addDraft(DO_3, { delivery_type: 'LORRY' });
    expect(await parcelsIn(await askTms([DO_1, DO_2, DO_3, crypto.randomUUID()].join(',')))).toEqual([]);
    expect(await parcelsIn(await askTms(DO_1, { companyId: '2' }))).toHaveLength(1);
  });

  it.each([
    ['no key', '', {}],
    ['a wrong key', 'Bearer wrong', {}],
    ['an empty key', 'Bearer ', {}],
    ['any key while ours is not set', `Bearer ${KEY}`, { ERP_SERVICE_TOKEN: undefined }],
    ['an empty key while ours is empty', 'Bearer ', { ERP_SERVICE_TOKEN: '' }],
  ])('refuses %s', async (_label, key, settings) => {
    const response = await askTms(DO_1, { key, settings });
    expect([response.status, await response.json()]).toMatchObject([401, { error: 'bad_service_token' }]);
  });

  it.each([
    ['no ids', '', '1'],
    ['an id that is not one', 'DO-1', '1'],
    ['more than 20 ids', Array.from({ length: 21 }, () => DO_1).join(','), '1'],
    ['no company', DO_1, ''],
    ['a company code', DO_1, 'HOUZS'],
  ])('answers 400 to %s', async (_label, ids, companyId) => {
    const response = await askTms(ids, { companyId });
    expect([response.status, await response.json()]).toMatchObject([400, { error: 'invalid_query' }]);
  });

  it('says 503 without a database, and is not on the public address', async () => {
    expect((await askTms(DO_1, { settings: { HYPERDRIVE: undefined } })).status).toBe(503);
    const response = await app.request(`/internal/erp/parcel-steps?ids=${DO_1}`, { headers: { Authorization: `Bearer ${KEY}`, 'X-Company-Id': '1' } }, { ...env, ERP_SERVICE_TOKEN: KEY });
    expect(response.status).toBe(404);
  });
});

describe('POST /api/tms/test/parcels/status, for testers on staging (D24)', () => {
  const PATH = '/test/parcels/status';
  const PARCEL = { ...BOOKED, courier_code: 'FAKE', courier_tracking_no: TRACKING_NO, courier_pickup_slot_start: '2026-12-21T01:00:00Z', courier_pickup_slot_end: '2026-12-21T04:00:00Z' };
  const sent: StatusMessage[] = [];
  const settings = {
    STATUS_QUEUE: {
      send: (message: StatusMessage) => {
        sent.push(message);
        return Promise.resolve();
      },
    },
  };

  const move = (erp: Erp, status: unknown, more: object = {}) => call('POST', PATH, { erp, body: { doId: DO_1, status }, settings, ...more });

  async function moveAndDeliver(erp: Erp, status: string) {
    expect(await move(erp, status)).toEqual({ status: 202, json: { doId: DO_1, status: status.toUpperCase() } });
    const message = sent.at(-1);
    if (message === undefined) throw new Error('nothing was queued');
    const batch = createMessageBatch<StatusMessage>('houzs-tms-status-staging', [{ id: message.pushId, timestamp: Date.now(), attempts: 1, body: message }]);
    await worker.queue(batch, { ...env, HYPERDRIVE, ...STAGING, ...erp.bindings, ...settings });
    expect(await getQueueResult(batch, createExecutionContext())).toMatchObject({ explicitAcks: [message.pushId] });
  }

  beforeEach(async () => {
    sent.length = 0;
    await addDraft(DO_1, PARCEL);
    await addCourierOrder('DO-1', 'PENDING_PICKUP');
    await owner`UPDATE tms.fake_courier_orders SET pickup_date = '2026-12-21'`;
  });

  it('moves the parcel the whole way a real message goes: the DO, the ERP, the bell and what the ERP shows', async () => {
    const erp = erpWith({});
    await moveAndDeliver(erp, 'picked_up');
    expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_status: 'IN_TRANSIT', courier_last_error_kind: null });
    await moveAndDeliver(erp, 'ON_HOLD');
    expect(erp.alerts()).toMatchObject([{ kind: 'COURIER_PROBLEM', doId: DO_1 }]);
    await moveAndDeliver(erp, 'DELIVERED');
    expect(await savedDo(DO_1)).toMatchObject({ status: 'DELIVERED', courier_status: 'DELIVERED' });
    expect(await parcelsIn(await askTms(DO_1))).toMatchObject([
      { courier: 'SPX', status: 'DELIVERED', expectedDelivery: { from: '2026-12-23', to: '2026-12-25' }, steps: [{ statusLabel: 'In Transit' }, { statusLabel: 'On Hold' }, { statusLabel: 'Delivered' }] },
    ]);
  });

  it('answers 404 to everyone where no courier is simulated, as in production, and moves nothing', async () => {
    for (const capabilities of [['scm.access', 'scm.do.courier_manage'], ['*']]) {
      expect(await move(erpWith({}), 'DELIVERED', { capabilities, settings: { ...settings, SIMULATED_COURIERS: [] } })).toMatchObject({ status: 404, json: { error: 'not_found' } });
    }
    expect([sent, (await owner`SELECT history FROM tms.fake_courier_orders`)[0]?.['history']]).toMatchObject([[], [{ statusCode: 'PENDING_PICKUP' }]]);
  });

  it('needs Courier manage', async () => {
    expect((await move(erpWith({}), 'DELIVERED', { capabilities: ['scm.access', 'scm.do.courier_view'] })).status).toBe(403);
    expect(sent).toEqual([]);
  });

  it('never moves a parcel of the real courier, of another company or without an order', async () => {
    const erp = erpWith({});
    expect(await move(erp, 'DELIVERED', { companyId: 2 })).toMatchObject({ status: 404, json: { error: 'parcel_not_found' } });
    await owner`UPDATE scm.delivery_orders SET courier_code = 'SPX'`;
    expect((await move(erp, 'DELIVERED')).status).toBe(404);
    await owner`UPDATE scm.delivery_orders SET courier_code = 'FAKE', courier_tracking_no = NULL`;
    expect((await move(erp, 'DELIVERED')).status).toBe(404);
    expect(sent).toEqual([]);
  });

  it.each([
    ['a status that does not exist', { doId: DO_1, status: 'EATEN' }],
    ['no status', { doId: DO_1 }],
    ['no DO', { status: 'DELIVERED' }],
    ['no object', null],
  ])('answers 400 to %s', async (_label, body) => {
    expect(await call('POST', PATH, { erp: erpWith({}), body, settings })).toMatchObject({ status: 400, json: { error: 'invalid_body' } });
  });
});
