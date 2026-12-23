import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { CourierCode, CourierStatus } from '../../src/courier/courier';
import { statusLabel } from '../../src/courier/status-label';
import { app } from '../../src/index';
import { errorForLog } from '../../src/routes/errors';
import { readParcelQuery } from '../../src/routes/parcel-query';
import { LOGIN_TOKEN, operationsClaims, signedPass } from '../auth/passes';

async function headers() {
  const pass = await signedPass(operationsClaims({}), { exp: 4_000_000_000_000, iat: Date.now() - 1_000 });
  return { Authorization: `Bearer ${LOGIN_TOKEN}`, 'X-Session-Pass': pass };
}

describe('GET /api/tms/parcels without a database', () => {
  it('refuses a caller with no pass', async () => {
    expect((await exports.default.fetch('https://tms.test/api/tms/parcels')).status).toBe(401);
  });

  it('refuses a bad query before it opens the database', async () => {
    const response = await app.request('/api/tms/parcels?status=NO_SUCH_STATUS', { headers: await headers() }, env);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_query' });
  });

  it('says courier is not available yet while the database is not set up', async () => {
    const response = await app.request('/api/tms/parcels', { headers: await headers() }, env);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'database_not_configured' });
  });
});

describe('readParcelQuery', () => {
  const read = (query: string) => readParcelQuery(new URLSearchParams(query));

  it('reads nothing as page 1 with no filter', () => {
    expect(read('')).toEqual({ query: { search: '', statuses: [], page: 1 } });
  });

  it('trims the search and reads statuses in any case', () => {
    expect(read('search=%20abc%20&status=booked,%20Not_Booked&page=2')).toEqual({ query: { search: 'abc', statuses: ['BOOKED', 'NOT_BOOKED'], page: 2 } });
  });

  it.each(['page=0', 'page=-1', 'page=1.5', 'page=x', 'page=99999', 'status=BOOKED,NO_SUCH_STATUS', `search=${'a'.repeat(101)}`])('refuses %s', (query) => {
    expect(read(query)).toHaveProperty('problem');
  });
});

describe('statusLabel', () => {
  it.each([
    [CourierCode.SPX, CourierStatus.PROBLEM, '5001', 'Pickup Failed'],
    [CourierCode.FAKE, CourierStatus.PROBLEM, 'PICKUP_FAILED', 'Pickup Failed'],
    [CourierCode.SPX, CourierStatus.PACKED, '1001', 'Packed'],
    [CourierCode.SPX, CourierStatus.IN_TRANSIT, '8888', 'In Transit'],
    [null, CourierStatus.BOOKED, null, 'Pending Pickup'],
  ])('calls courier %s, status %s, code %s "%s"', (courier, status, code, label) => {
    expect(statusLabel(courier, status, code)).toBe(label);
  });
});

describe('errorForLog', () => {
  it('keeps the database error and leaves out the query with what the user typed', () => {
    const cause = Object.assign(new Error('permission denied for table x'), { code: '42501' });
    const error = new Error('Failed query: select ... params: Tan Mei Ling', { cause });
    expect(errorForLog(error)).toEqual({ name: 'Error', code: '42501', reason: 'permission denied for table x' });
  });
});
