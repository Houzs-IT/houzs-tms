import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { app } from '../../src/index';
import { LOGIN_TOKEN, operationsClaims, signedPass } from '../auth/passes';

const DO_ID = '6f1c2a3e-0000-4000-8000-000000000001';

async function print(body: unknown): Promise<Response> {
  const pass = await signedPass(operationsClaims({}), { exp: 4_000_000_000_000, iat: Date.now() - 1_000 });
  const headers = { Authorization: `Bearer ${LOGIN_TOKEN}`, 'X-Session-Pass': pass };
  return app.request('/api/tms/parcels/labels', { method: 'POST', headers, body: JSON.stringify(body) }, env);
}

describe('POST /api/tms/parcels/labels without a database', () => {
  it('refuses a caller with no pass', async () => {
    expect((await exports.default.fetch('https://tms.test/api/tms/parcels/labels', { method: 'POST' })).status).toBe(401);
  });

  it.each<[string, unknown, string]>([
    ['no list', { printAnyway: false }, 'Send 1 to 100 parcels at a time.'],
    ['an empty list', { doIds: [], printAnyway: false }, 'Send 1 to 100 parcels at a time.'],
    ['101 parcels', { doIds: Array.from({ length: 101 }, () => DO_ID), printAnyway: false }, 'Send 1 to 100 parcels at a time.'],
    ['ids that are not ids', { doIds: [DO_ID, 'DO-1', 7], printAnyway: false }, 'Parcel 2: The delivery order id is not valid. Parcel 3: The delivery order id is not valid.'],
    ['no choice about unconfirmed parcels', { doIds: [DO_ID] }, 'printAnyway must be true or false.'],
  ])('refuses %s before it opens the database', async (_label, body, message) => {
    const response = await print(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_body', message });
  });

  it('says courier is not available yet while the database is not set up', async () => {
    const response = await print({ doIds: [DO_ID], printAnyway: false });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'database_not_configured', message: 'Courier is not available yet, please contact IT.' });
  });
});
