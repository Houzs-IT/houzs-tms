import { env } from 'cloudflare:workers';
import postgres from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import spec from '../contracts/tms.openapi.json';
import { app } from '../src/index';
import { COMPANY_2990, HOUZS, LOGIN_TOKEN, operationsClaims, signedPass } from '../test/auth/passes';
import { fakeErp } from '../test/erp/fake-erp';

const { TEST_OWNER_DATABASE } = env as unknown as { TEST_OWNER_DATABASE: string };
const owner = postgres(TEST_OWNER_DATABASE, { max: 1, prepare: false, fetch_types: false });

const PATH = '/api/tms/settings/warehouses';
const KL = '8a2b4c6d-0000-4000-8000-000000000001';
const PG = '8a2b4c6d-0000-4000-8000-000000000002';
const CLOSED = '8a2b4c6d-0000-4000-8000-000000000003';
const OLD = '8a2b4c6d-0000-4000-8000-000000000004';
const OTHER_COMPANY = '8a2b4c6d-0000-4000-8000-000000000009';

const WAREHOUSES = [
  { id: KL, code: 'KL', name: 'Kuala Lumpur', isActive: true },
  { id: CLOSED, code: 'CL', name: 'Closed', isActive: false },
  { id: OLD, code: 'OLD', name: 'Old store', isActive: false },
  { id: PG, code: 'PG', name: 'Penang', isActive: true },
];
const erpUp = () => fakeErp(() => Response.json({ warehouses: WAREHOUSES }));
const erpRefusing = () => fakeErp(() => Response.json({ error: 'bad_service_token', message: 'x' }, { status: 401 }));
const erpDown = () => fakeErp(() => Response.json({ error: 'load_failed', message: 'x' }, { status: 500 }));

const SENDER = { name: 'Houzs PG', phone: '04-1234567', address: '1 Jalan Contoh, Penang', postcode: '11900' };
const DELIVERY_MAN = { name: 'Ali', phone: '0123456789' };

interface Entry {
  warehouseId: string;
  [field: string]: unknown;
}

async function call(method: string, path: string, body: unknown, erp: ReturnType<typeof fakeErp>, companyId: number) {
  const pass = await signedPass(operationsClaims({ companies: [HOUZS, COMPANY_2990] }), { exp: 4_000_000_000_000, iat: Date.now() - 1_000 });
  const headers = { Authorization: `Bearer ${LOGIN_TOKEN}`, 'X-Session-Pass': pass, 'X-Company-Id': String(companyId) };
  return app.request(path, { method, headers, ...(body === null ? {} : { body: JSON.stringify(body) }) }, { ...env, ...erp.bindings });
}

const save = (warehouseId: string, body: unknown) => call('PUT', `${PATH}/${warehouseId}`, body, erpUp(), HOUZS.id);

async function list(companyId: number): Promise<Entry[]> {
  const response = await call('GET', PATH, null, erpUp(), companyId);
  expect(response.status).toBe(200);
  return (await response.json<{ warehouses: Entry[] }>()).warehouses;
}

const savedRows = () => owner`SELECT * FROM tms.courier_settings ORDER BY created_at`;

const row = (companyId: number, warehouseId: string) => ({
  company_id: companyId,
  warehouse_id: warehouseId,
  sender_name: SENDER.name,
  sender_phone: SENDER.phone,
  sender_address: SENDER.address,
  sender_postcode: SENDER.postcode,
});

beforeEach(async () => {
  await owner`TRUNCATE tms.courier_settings, tms.settings`;
});

describe('GET /api/tms/settings/warehouses', () => {
  it('lists active warehouses, and an inactive one only when it has settings', async () => {
    await owner`INSERT INTO tms.courier_settings ${owner(row(HOUZS.id, OLD))}`;
    const entries = await list(HOUZS.id);
    expect(entries.map(({ code, isActive }) => [code, isActive])).toEqual([
      ['KL', true],
      ['OLD', false],
      ['PG', true],
    ]);
    expect(entries[0]).toEqual({ warehouseId: KL, code: 'KL', name: 'Kuala Lumpur', isActive: true, sender: null, deliveryMan: null, updatedAt: null });
    expect(entries[1]).toMatchObject({ sender: SENDER, deliveryMan: null, updatedAt: expect.any(String) as unknown });
  });

  it('never shows the settings of another company', async () => {
    await owner`INSERT INTO tms.courier_settings ${owner(row(COMPANY_2990.id, KL))}`;
    expect((await list(HOUZS.id))[0]).toMatchObject({ warehouseId: KL, sender: null });
    expect((await list(COMPANY_2990.id))[0]).toMatchObject({ warehouseId: KL, sender: SENDER });
  });

  it('asks the ERP for the company and as the user who is signed in', async () => {
    const erp = erpUp();
    await call('GET', PATH, null, erp, COMPANY_2990.id);
    expect(erp.requests.map(({ headers }) => [headers.get('X-Company-Id'), headers.get('X-Acting-User')])).toEqual([['2', '42']]);
  });

  it('says so when the ERP cannot be reached', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await call('GET', PATH, null, erpDown(), HOUZS.id);
    log.mockRestore();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'erp_unavailable', message: 'The ERP did not answer. Please try again.' });
  });

  it('says to contact IT when the ERP refuses the call', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await call('GET', PATH, null, erpRefusing(), HOUZS.id);
    log.mockRestore();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'erp_refused', message: 'Courier is not available yet, please contact IT.' });
  });
});

describe('PUT /api/tms/settings/warehouses/{warehouseId}', () => {
  it('saves a warehouse, answers with it, and records who did it', async () => {
    const response = await save(PG, { sender: SENDER, deliveryMan: DELIVERY_MAN });
    expect(response.status).toBe(200);
    const saved = await response.json<Entry>();
    expect(saved).toEqual({ warehouseId: PG, code: 'PG', name: 'Penang', isActive: true, sender: SENDER, deliveryMan: DELIVERY_MAN, updatedAt: expect.any(String) as unknown });
    expect((await list(HOUZS.id)).find(({ warehouseId }) => warehouseId === PG)).toEqual(saved);
    expect(await savedRows()).toMatchObject([{ company_id: '1', updated_by: '42' }]);
  });

  it('replaces the settings the second time, the last save wins, and can remove the delivery man', async () => {
    const first = await (await save(PG, { sender: SENDER, deliveryMan: DELIVERY_MAN })).json<Entry>();
    const second = await (await save(PG.toUpperCase(), { sender: { ...SENDER, name: 'New name' }, deliveryMan: null })).json<Entry>();
    expect(second).toMatchObject({ sender: { ...SENDER, name: 'New name' }, deliveryMan: null });
    expect(Date.parse(String(second['updatedAt']))).toBeGreaterThan(Date.parse(String(first['updatedAt'])));
    expect(await savedRows()).toHaveLength(1);
  });

  it('leaves the same warehouse id of another company alone', async () => {
    await owner`INSERT INTO tms.courier_settings ${owner({ ...row(COMPANY_2990.id, PG), sender_name: '2990 sender' })}`;
    await save(PG, { sender: SENDER, deliveryMan: null });
    expect((await savedRows()).map(({ company_id: id, sender_name: name }) => [id as string, name as string])).toEqual([
      ['2', '2990 sender'],
      ['1', 'Houzs PG'],
    ]);
  });

  it.each([OTHER_COMPANY, 'not-an-id'])('saves nothing for a warehouse the ERP does not list: %s', async (warehouseId) => {
    const response = await save(warehouseId, { sender: SENDER, deliveryMan: null });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: 'warehouse_not_found' });
    expect(await savedRows()).toHaveLength(0);
  });

  it('saves nothing when the ERP cannot be reached', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await call('PUT', `${PATH}/${PG}`, { sender: SENDER, deliveryMan: null }, erpDown(), HOUZS.id);
    log.mockRestore();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'erp_unavailable', message: 'The ERP did not answer. Nothing was saved. Please try again.' });
    expect(await savedRows()).toHaveLength(0);
  });

  it('saves nothing and says to contact IT when the ERP refuses the call', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await call('PUT', `${PATH}/${PG}`, { sender: SENDER, deliveryMan: null }, erpRefusing(), HOUZS.id);
    log.mockRestore();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'erp_refused', message: 'Courier is not available yet, please contact IT.' });
    expect(await savedRows()).toHaveLength(0);
  });

  it('saves nothing for bad details, and says what is wrong without asking the ERP', async () => {
    const erp = erpUp();
    const response = await call('PUT', `${PATH}/${PG}`, { sender: { ...SENDER, postcode: '1' }, deliveryMan: null }, erp, HOUZS.id);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_body', message: 'Sender postcode must be 5 digits.' });
    expect(erp.requests).toHaveLength(0);
    expect(await savedRows()).toHaveLength(0);
  });
});

describe('/api/tms/settings/company', () => {
  const COMPANY_PATH = '/api/tms/settings/company';
  const companySettings = async (companyId: number) => (await call('GET', COMPANY_PATH, null, erpUp(), companyId)).json();
  const saveSettings = (body: object) => call('PUT', COMPANY_PATH, body, erpUp(), HOUZS.id);
  const saveMinutes = (bookingRetryMinutes: unknown) => saveSettings({ statusCheckMinutes: 60, bookingRetryMinutes });

  it('gives an hour while nobody has chosen, without asking the ERP', async () => {
    const erp = erpDown();
    expect(await (await call('GET', COMPANY_PATH, null, erp, HOUZS.id)).json()).toEqual({ statusCheckMinutes: 60, bookingRetryMinutes: 60, updatedAt: null });
    expect(erp.requests).toHaveLength(0);
  });

  it('saves what the company chose, records who did it, and leaves the other company alone', async () => {
    const response = await saveMinutes(30);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ statusCheckMinutes: 60, bookingRetryMinutes: 30, updatedAt: expect.any(String) as unknown });
    await saveMinutes(120);
    expect(await companySettings(HOUZS.id)).toMatchObject({ bookingRetryMinutes: 120 });
    expect(await companySettings(COMPANY_2990.id)).toEqual({ statusCheckMinutes: 60, bookingRetryMinutes: 60, updatedAt: null });
    expect(await owner`SELECT company_id, booking_retry_minutes, status_check_minutes, updated_by FROM tms.settings`).toEqual([
      { company_id: '1', booking_retry_minutes: 120, status_check_minutes: 60, updated_by: '42' },
    ]);
  });

  it('saves how often the courier is asked, and says nothing was saved while only the timer has been here (D19)', async () => {
    await owner`INSERT INTO tms.settings (company_id, last_status_check_at) VALUES (1, now())`;
    expect(await companySettings(HOUZS.id)).toEqual({ statusCheckMinutes: 60, bookingRetryMinutes: 60, updatedAt: null });
    expect(await (await saveSettings({ statusCheckMinutes: 15, bookingRetryMinutes: 60 })).json()).toEqual({ statusCheckMinutes: 15, bookingRetryMinutes: 60, updatedAt: expect.any(String) as unknown });
    expect(await owner`SELECT last_status_check_at FROM tms.settings`).toEqual([{ last_status_check_at: expect.any(Date) as unknown }]);
  });

  it('saves nothing for a time that is not allowed', async () => {
    const response = await saveMinutes(29);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_body' });
    expect(await owner`SELECT 1 FROM tms.settings`).toHaveLength(0);
  });

  it('has exactly the fields and the limits of the contract', async () => {
    const { CompanySettings, CompanySettingsChange } = spec.components.schemas;
    expect(Object.keys((await companySettings(HOUZS.id)) as object).toSorted()).toEqual(CompanySettings.required.toSorted());
    expect(CompanySettingsChange.required.toSorted()).toEqual(['bookingRetryMinutes', 'statusCheckMinutes']);
    for (const field of ['statusCheckMinutes', 'bookingRetryMinutes'] as const) {
      const { minimum, maximum } = CompanySettingsChange.properties[field];
      const statuses = await Promise.all([minimum - 1, minimum, maximum, maximum + 1].map(async (minutes) => (await saveSettings({ statusCheckMinutes: 60, bookingRetryMinutes: 60, [field]: minutes })).status));
      expect(statuses).toEqual([400, 200, 200, 400]);
    }
  });
});

describe('the API contract', () => {
  it('has exactly the fields of the answer and of the body', async () => {
    const { WarehouseSettings, WarehouseSettingsChange, SenderDetails, DeliveryMan } = spec.components.schemas;
    const saved = await (await save(PG, spec.paths['/settings/warehouses/{warehouseId}'].put.requestBody.content['application/json'].example)).json<Entry>();
    expect(Object.keys(saved).sort()).toEqual([...WarehouseSettings.required].sort());
    expect(Object.keys(saved['sender'] as object).sort()).toEqual([...SenderDetails.required].sort());
    expect(Object.keys(saved['deliveryMan'] as object).sort()).toEqual([...DeliveryMan.required].sort());
    expect([...WarehouseSettingsChange.required].sort()).toEqual(['deliveryMan', 'sender']);
  });
});
