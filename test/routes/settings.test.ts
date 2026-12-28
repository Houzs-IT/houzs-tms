import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { app } from '../../src/index';
import { readCompanySettings, readWarehouseSettings } from '../../src/routes/settings-body';
import { LOGIN_TOKEN, operationsClaims, signedPass } from '../auth/passes';
import { fakeErp } from '../erp/fake-erp';

const PATH = '/api/tms/settings/warehouses';
const WAREHOUSE = '8a2b4c6d-0000-4000-8000-000000000003';
const SENDER = { name: 'Houzs PG', phone: '04-123 4567', address: '1 Jalan Contoh, Penang', postcode: '11900' };
const DELIVERY_MAN = { name: 'Ali', phone: '+60 12-345 6789' };

async function call(method: string, path: string, claims: Parameters<typeof operationsClaims>[0], bindings: object) {
  const pass = await signedPass(operationsClaims(claims), { exp: 4_000_000_000_000, iat: Date.now() - 1_000 });
  const body = method === 'PUT' ? { body: JSON.stringify({ sender: SENDER, deliveryMan: null }) } : {};
  return app.request(path, { method, headers: { Authorization: `Bearer ${LOGIN_TOKEN}`, 'X-Session-Pass': pass }, ...body }, { ...env, ...bindings });
}

describe('courier settings access (D10)', () => {
  const erp = fakeErp(() => Response.json({ warehouses: [] })).bindings;

  it.each([
    ['Courier manage', { scm_config_writer: false }, 503, 403],
    ['the settings right', { position_capabilities: [] }, 503, 503],
    ['only Courier view', { scm_config_writer: false, position_capabilities: ['scm.do.courier_view'] }, 403, 403],
  ])('with %s', async (_label, claims, read, change) => {
    expect((await call('GET', PATH, claims, erp)).status).toBe(read);
    expect((await call('PUT', `${PATH}/${WAREHOUSE}`, claims, erp)).status).toBe(change);
  });

  it.each([
    ['Courier manage', { scm_config_writer: false }, 503, 403],
    ['the settings right', { position_capabilities: [] }, 503, 400],
    ['only Courier view', { scm_config_writer: false, position_capabilities: ['scm.do.courier_view'] }, 403, 403],
  ])("guards the company's settings the same way: %s", async (_label, claims, read, change) => {
    expect((await call('GET', '/api/tms/settings/company', claims, erp)).status).toBe(read);
    expect((await call('PUT', '/api/tms/settings/company', claims, erp)).status).toBe(change);
  });

  it('says courier is not available yet while the ERP connection is not set up', async () => {
    const database = { HYPERDRIVE: { connectionString: 'postgres://nobody@127.0.0.1:1/none' } };
    for (const [method, path] of [['GET', PATH], ['PUT', `${PATH}/${WAREHOUSE}`]] as const) {
      const response = await call(method, path, {}, database);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: 'erp_not_configured' });
    }
  });
});

describe('readCompanySettings', () => {
  it.each([30, 60, 1440])('takes %d minutes', (bookingRetryMinutes) => {
    expect(readCompanySettings({ statusCheckMinutes: 60, bookingRetryMinutes })).toEqual({ settings: { statusCheckMinutes: 60, bookingRetryMinutes } });
  });

  it.each([15, 1440])('takes %d minutes between two status checks', (statusCheckMinutes) => {
    expect(readCompanySettings({ statusCheckMinutes, bookingRetryMinutes: 60 })).toEqual({ settings: { statusCheckMinutes, bookingRetryMinutes: 60 } });
  });

  it.each([14, 1441, 30.5, '60', undefined])('refuses %s between two status checks', (statusCheckMinutes) => {
    expect(readCompanySettings({ statusCheckMinutes, bookingRetryMinutes: 60 })).toEqual({ problems: ['The time between two status checks must be 15 minutes to 24 hours, in whole minutes.'] });
  });

  it.each([29, 1441, 60.5, '60', null, undefined])('refuses %s', (bookingRetryMinutes) => {
    expect(readCompanySettings({ statusCheckMinutes: 60, bookingRetryMinutes })).toEqual({ problems: ['The time to keep trying a booking must be 30 minutes to 24 hours, in whole minutes.'] });
  });

  it('refuses a body that is no object', () => {
    expect(readCompanySettings(null)).toHaveProperty('problems');
  });
});

describe('readWarehouseSettings', () => {
  const read = (changes: object) => readWarehouseSettings({ sender: SENDER, deliveryMan: DELIVERY_MAN, ...changes });

  it('accepts complete settings, trimmed, and no delivery man', () => {
    expect(read({ sender: { ...SENDER, name: '  Houzs PG ' } })).toEqual({ settings: { sender: SENDER, deliveryMan: DELIVERY_MAN } });
    expect(read({ deliveryMan: null })).toEqual({ settings: { sender: SENDER, deliveryMan: null } });
  });

  it.each([
    ['no sender name', { sender: { ...SENDER, name: ' ' } }, 'Sender name is missing.'],
    ['a long sender name', { sender: { ...SENDER, name: 'x'.repeat(65) } }, 'Sender name is longer than 64 characters.'],
    ['a bad sender phone', { sender: { ...SENDER, phone: '12345' } }, 'Sender phone number is not a valid Malaysian number.'],
    ['no address', { sender: { ...SENDER, address: '' } }, 'Sender address is missing.'],
    ['a long address', { sender: { ...SENDER, address: 'x'.repeat(257) } }, 'Sender address is longer than 256 characters.'],
    ['a bad postcode', { sender: { ...SENDER, postcode: '119' } }, 'Sender postcode must be 5 digits.'],
    ['a delivery man without a phone', { deliveryMan: { name: 'Ali', phone: '' } }, 'Delivery man phone number is not a valid Malaysian number.'],
    ['a delivery man without a name', { deliveryMan: { name: '', phone: '0123456789' } }, 'Delivery man name is missing.'],
  ])('refuses %s', (_label, changes, problem) => {
    expect(read(changes)).toEqual({ problems: [problem] });
  });

  it('names every problem at once', () => {
    expect(read({ sender: { ...SENDER, phone: '1', postcode: '1' } })).toEqual({
      problems: ['Sender phone number is not a valid Malaysian number.', 'Sender postcode must be 5 digits.'],
    });
  });

  it.each([null, [], 'text', {}, { sender: SENDER }, { sender: SENDER, deliveryMan: 'Ali' }, { sender: { ...SENDER, phone: 123456789 }, deliveryMan: null }])(
    'refuses a body with another shape: %j',
    (body) => {
      expect(readWarehouseSettings(body)).toHaveProperty('problems');
    },
  );
});
