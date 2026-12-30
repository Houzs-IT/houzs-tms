import { createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { COMPANY_2990 } from '../test/auth/passes';
import { DO_1, HYPERDRIVE, STAGING, TRACKING_NO, WATCHED, addCourierOrder, addDraft, call, erpWith, owner, queue, resetTables, savedDo, type Erp } from './booking-helpers';

const PATH = '/test/courier/outage';
const PACKED = {
  status: 'LOADED',
  courier_code: 'FAKE',
  courier_order_ref: 'DO-1',
  courier_tracking_no: TRACKING_NO,
  courier_status: 'PACKED',
  courier_status_code: 'PENDING_PICKUP',
  courier_status_at: '2026-12-20T01:00:00.000Z',
  courier_packed_at: '2026-12-20T03:00:00.000Z',
};

const setDown = (isDown: unknown, more: object = {}) => call('POST', PATH, { erp: erpWith({}), body: { isDown }, ...more });
const outageRows = () => owner`SELECT company_id FROM tms.fake_courier_outages`;
const silences = () => owner`SELECT company_id, no_answer_since <= now() - interval '1 day' AS is_long FROM tms.courier_outages`;
const endHour = () => owner`UPDATE tms.fake_courier_outages SET until = now()`;
const mark = (erp: Erp) => call('POST', '/parcels/mark-picked-up', { erp, body: { doId: DO_1, reason: 'The driver signed for it.' } });

async function hasButton(): Promise<unknown> {
  const { json } = await call('GET', '/parcels', { erp: erpWith({}) });
  return (json['salesOrders'] as { parcels: { canMarkPickedUp: boolean }[] }[]).flatMap(({ parcels }) => parcels)[0]?.canMarkPickedUp;
}

async function checkNow(): Promise<void> {
  await owner`UPDATE tms.settings SET last_status_check_at = NULL`;
  await worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: new Date() }), { ...env, HYPERDRIVE, ...STAGING, COMPANIES: [WATCHED], BOOKING_QUEUE: queue, ...erpWith({}).bindings });
}

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await resetTables();
  await owner`INSERT INTO tms.settings (company_id, last_status_check_at) VALUES (1, now())`;
  await addDraft(DO_1, PACKED);
  await addCourierOrder('DO-1', 'PENDING_PICKUP');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /api/tms/test/courier/outage, for testers on staging (D24)', () => {
  it('shows the button at once, lets staff mark the parcel, and a status check changes neither', async () => {
    expect(await hasButton()).toBe(false);
    const { status, json } = await setDown(true);
    expect([status, json['isDown']]).toEqual([200, true]);
    const minutesLeft = (Date.parse(json['until'] as string) - Date.now()) / 60_000;
    expect(minutesLeft).toBeGreaterThan(58);
    expect(minutesLeft).toBeLessThan(62);
    await checkNow();
    expect(await hasButton()).toBe(true);
    expect(await mark(erpWith({}))).toMatchObject({ status: 200, json: { result: 'MARKED', message: null } });
    expect(await savedDo(DO_1)).toMatchObject({ status: 'IN_TRANSIT', courier_status: 'IN_TRANSIT' });
  });

  it('answers again and takes the button away when it is switched off', async () => {
    await setDown(true);
    expect(await setDown(false)).toEqual({ status: 200, json: { isDown: false, until: null } });
    expect([await hasButton(), await outageRows(), await silences()]).toEqual([false, [], []]);
    await checkNow();
    expect(await silences()).toEqual([]);
  });

  it('answers again by itself after the hour, and the next status check takes the button away', async () => {
    await setDown(true);
    await endHour();
    expect(await mark(erpWith({}))).toMatchObject({ status: 200, json: { result: 'COURIER_ANSWERED' } });
    await setDown(true);
    await endHour();
    await checkNow();
    expect([await hasButton(), await silences()]).toEqual([false, []]);
  });

  it('starts a new hour when it is switched on again, and makes a short silence a long one', async () => {
    await owner`INSERT INTO tms.courier_outages (company_id, courier_code, no_answer_since) VALUES (1, 'FAKE', now())`;
    await setDown(true);
    await endHour();
    await setDown(true);
    expect([await outageRows(), await silences()]).toMatchObject([[{ company_id: '1' }], [{ company_id: '1', is_long: true }]]);
    expect(await owner`SELECT 1 AS down FROM tms.fake_courier_outages WHERE until > now()`).toHaveLength(1);
  });

  it('touches its own company only', async () => {
    expect((await setDown(true, { companyId: COMPANY_2990.id })).status).toBe(200);
    expect([await outageRows(), await hasButton()]).toMatchObject([[{ company_id: '2' }], false]);
    await setDown(true);
    await setDown(false, { companyId: COMPANY_2990.id });
    expect([await outageRows(), await hasButton()]).toMatchObject([[{ company_id: '1' }], true]);
  });

  it('answers 404 to everyone where no courier is simulated, as in production, and saves nothing', async () => {
    for (const capabilities of [['scm.access', 'scm.do.courier_manage'], ['*']]) {
      expect(await setDown(true, { capabilities, settings: { SIMULATED_COURIERS: [] } })).toMatchObject({ status: 404, json: { error: 'not_found' } });
    }
    expect([await outageRows(), await silences()]).toEqual([[], []]);
  });

  it('needs Courier manage', async () => {
    expect((await setDown(true, { capabilities: ['scm.access', 'scm.do.courier_view'] })).status).toBe(403);
    expect(await outageRows()).toEqual([]);
  });

  it.each([['true'], [1], [null], [undefined]])('answers 400 to isDown %s', async (isDown) => {
    expect(await setDown(isDown)).toMatchObject({ status: 400, json: { error: 'invalid_body' } });
    expect(await outageRows()).toEqual([]);
  });
});
