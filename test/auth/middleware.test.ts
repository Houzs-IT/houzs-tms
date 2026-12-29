import { env } from 'cloudflare:workers';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { CourierNeed } from '../../src/auth/access';
import { requireCourierAccess, type AuthBindings, type AuthVariables } from '../../src/auth/middleware';
import { COMPANY_2990, HOUZS, LOGIN_TOKEN, operationsClaims, signedPass } from './passes';
import { PassRefusal } from '@houzs-it/auth';
import { AccessRefusal, AuthErrorCode } from '../../src/auth/refusals';

const app = new Hono<{ Bindings: AuthBindings; Variables: AuthVariables }>();
app.get('/parcels', requireCourierAccess(CourierNeed.VIEW), (c) => c.json({ uid: c.get('user').uid, companyId: c.get('companyId') }));
app.post('/scan', requireCourierAccess(CourierNeed.AWB_SCAN), (c) => c.json({ ok: true }));
app.post('/settings', requireCourierAccess(CourierNeed.CHANGE_SETTINGS), (c) => c.json({ ok: true }));

const farFuture = { exp: 4_000_000_000_000, iat: Date.now() - 1_000 };

async function call(path: string, method: string, headers: Record<string, string>, bindings: Partial<AuthBindings>) {
  return app.request(path, { method, headers }, { ...env, ...bindings });
}

async function headersFor(claims: ReturnType<typeof operationsClaims>, companyId: string) {
  return { Authorization: `Bearer ${LOGIN_TOKEN}`, 'X-Session-Pass': await signedPass(claims, farFuture), 'X-Company-Id': companyId };
}

async function headersWithoutCompany(claims: ReturnType<typeof operationsClaims>, site: string | undefined) {
  const headers = { Authorization: `Bearer ${LOGIN_TOKEN}`, 'X-Session-Pass': await signedPass(claims, farFuture) };
  return site === undefined ? headers : { ...headers, 'X-Forwarded-Host': site };
}

describe('requireCourierAccess', () => {
  it('passes the user and company to the handler', async () => {
    const res = await call('/parcels', 'GET', await headersFor(operationsClaims({ companies: [HOUZS, COMPANY_2990] }), '2'), {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ uid: 42, companyId: 2 });
  });

  it.each([
    ['no pass', { 'X-Session-Pass': '' }, {}, PassRefusal.NO_PASS],
    ['an expired pass', {}, { exp: Date.now() - 1 }, PassRefusal.EXPIRED],
    ['a pass from another login', { Authorization: 'Bearer another-login' }, {}, PassRefusal.WRONG_SESSION],
    ['a pass signed with another key', { 'X-Session-Pass': 'hst1.e30.AAAA' }, {}, PassRefusal.BAD_SIGNATURE],
  ])('answers 401 for %s, which a new pass can fix (D8)', async (_label, changedHeaders, extra, reason) => {
    const pass = await signedPass(operationsClaims({}), { ...farFuture, ...extra });
    const res = await call('/parcels', 'GET', { Authorization: `Bearer ${LOGIN_TOKEN}`, 'X-Session-Pass': pass, 'X-Company-Id': '1', ...changedHeaders }, {});
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: AuthErrorCode.SESSION_EXPIRED, reason });
  });

  it.each([
    ['too old', { v: 5, companies: undefined }, PassRefusal.OLD_VERSION],
    ['unreadable', { companies: undefined }, PassRefusal.MALFORMED],
  ])('answers 503 for a pass that is %s, because signing in again gives the same pass (D8)', async (_label, extra, reason) => {
    const pass = await signedPass(operationsClaims({}), { ...farFuture, ...extra });
    const res = await call('/parcels', 'GET', { Authorization: `Bearer ${LOGIN_TOKEN}`, 'X-Session-Pass': pass, 'X-Company-Id': '1' }, {});
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'pass_not_supported', message: 'Courier is not available yet, please contact IT.', reason });
  });

  it.each([
    ['a crew PIN sign-in', 'field', 'field_session_scope'],
    ['a sign-in that must change its password', 'password_change', 'password_change_required'],
    ['an AI connector sign-in', 'pos_ai', 'pos_ai_session_scope'],
    ['a sign-in the TMS does not know', 'added_later', 'sign_in_not_supported'],
    ['a sign-in with an empty origin', '', 'sign_in_not_supported'],
  ])('refuses %s on every endpoint, a wildcard user and the AWB scan included (D8)', async (_label, origin, error) => {
    const loader = { permissions: ['*'], position_capabilities: ['scm.do.load'], origin };
    for (const [path, method] of [['/parcels', 'GET'], ['/settings', 'POST'], ['/scan', 'POST']] as const) {
      const res = await call(path, method, await headersFor(operationsClaims(loader), '1'), {});
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error });
    }
  });

  it('names the restricted sign-in before the company or the permission', async () => {
    const res = await call('/parcels', 'GET', await headersFor(operationsClaims({ origin: 'field', permissions: [], page_access: {} }), '99'), {});
    expect(await res.json()).toMatchObject({ error: 'field_session_scope' });
  });

  it('lets a POS PIN sign-in through to the permission check, as the ERP does', async () => {
    const res = await call('/parcels', 'GET', await headersFor(operationsClaims({ origin: 'pos' }), '1'), {});
    expect(res.status).toBe(200);
  });

  it.each([
    ['its id', '2'],
    ['its code', '2990'],
    ['its code in lower case with spaces', ' houzs '],
  ])('takes a company by %s (D9)', async (_label, pick) => {
    const res = await call('/parcels', 'GET', await headersFor(operationsClaims({ companies: [HOUZS, COMPANY_2990] }), pick), {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ companyId: pick.includes('houzs') ? 1 : 2 });
  });

  it.each([['a company not in the pass', '2990'], ['an unknown company', '3'], ['something that is not a company', '1; drop']])(
    'answers 403 for %s and does not fall back (D9)',
    async (_label, pick) => {
      const res = await call('/parcels', 'GET', await headersFor(operationsClaims({}), pick), {});
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: AuthErrorCode.NOT_YOUR_COMPANY });
    },
  );

  it.each([
    ['their only company', [COMPANY_2990], 'erp.houzscentury.com', 2],
    ['HOUZS on the main site', [COMPANY_2990, HOUZS], 'erp.houzscentury.com', 1],
    ['2990 on the 2990 site', [HOUZS, COMPANY_2990], 'erp.2990shome.com', 2],
    ['HOUZS when the site is not known', [COMPANY_2990, HOUZS], undefined, 1],
  ])('with no company header, uses %s (D9)', async (_label, companies, site, companyId) => {
    const res = await call('/parcels', 'GET', await headersWithoutCompany(operationsClaims({ companies }), site), {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ companyId });
  });

  it('with no company header, asks for a company when they have several and not the site default (D9)', async () => {
    const third = { id: 3, code: 'THIRD' };
    const res = await call('/parcels', 'GET', await headersWithoutCompany(operationsClaims({ companies: [HOUZS, third] }), 'erp.2990shome.com'), {});
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'pick_a_company' });
  });

  it('answers 403 to a user with no company at all', async () => {
    const res = await call('/parcels', 'GET', await headersWithoutCompany(operationsClaims({ companies: [] }), undefined), {});
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: AuthErrorCode.NOT_YOUR_COMPANY });
  });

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
