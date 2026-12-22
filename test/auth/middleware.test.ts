import { env } from 'cloudflare:workers';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { CourierNeed } from '../../src/auth/access';
import { requireCourierAccess, type AuthBindings, type AuthVariables } from '../../src/auth/middleware';
import { LOGIN_TOKEN, operationsClaims, signedPass } from './passes';
import { PassRefusal } from '@houzs-it/auth';
import { AccessRefusal, AuthErrorCode } from '../../src/auth/refusals';

const app = new Hono<{ Bindings: AuthBindings; Variables: AuthVariables }>();
app.get('/parcels', requireCourierAccess(CourierNeed.VIEW), (c) => c.json({ uid: c.get('user').uid, companyId: c.get('companyId') }));
app.post('/settings', requireCourierAccess(CourierNeed.CHANGE_SETTINGS), (c) => c.json({ ok: true }));

const farFuture = { exp: 4_000_000_000_000, iat: Date.now() - 1_000 };

async function call(path: string, method: string, headers: Record<string, string>, bindings: Partial<AuthBindings>) {
  return app.request(path, { method, headers }, { ...env, ...bindings });
}

async function headersFor(claims: ReturnType<typeof operationsClaims>, companyId: string) {
  return { Authorization: `Bearer ${LOGIN_TOKEN}`, 'X-Session-Pass': await signedPass(claims, farFuture), 'X-Company-Id': companyId };
}

describe('requireCourierAccess', () => {
  it('passes the user and company to the handler', async () => {
    const res = await call('/parcels', 'GET', await headersFor(operationsClaims({ companies: [1, 2] }), '2'), {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ uid: 42, companyId: 2 });
  });

  it('answers 401 with no pass, so the frontend renews and retries once (D8)', async () => {
    const res = await call('/parcels', 'GET', { Authorization: `Bearer ${LOGIN_TOKEN}`, 'X-Company-Id': '1' }, {});
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: AuthErrorCode.SESSION_EXPIRED, reason: PassRefusal.NO_PASS });
  });

  it.each([['a company not in the pass', '3'], ['no company', ''], ['a company id that is not a number', '1; drop']])(
    'answers 403 for %s (D9)',
    async (_label, companyId) => {
      const res = await call('/parcels', 'GET', await headersFor(operationsClaims({}), companyId), {});
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: AuthErrorCode.NOT_YOUR_COMPANY });
    },
  );

  it('answers 403 when the access rule refuses', async () => {
    const res = await call('/settings', 'POST', await headersFor(operationsClaims({ scm_config_writer: false }), '1'), {});
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: AuthErrorCode.FORBIDDEN, reason: AccessRefusal.NEEDS_CONFIG_WRITE });
  });

  it.each([['missing', undefined], ['too short', 'short']])('answers 503 when the signing key is %s', async (_label, key) => {
    const res = await call('/parcels', 'GET', await headersFor(operationsClaims({}), '1'), { SESSION_SIGNING_KEY: key });
    expect(res.status).toBe(503);
  });
});
