import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { PositionCohort, passIsRevoked, sessionIdFor, verifyPass, type PassInput } from '../../src/auth/pass';
import { LOGIN_TOKEN, NOW, operationsClaims, signedPass } from './passes';
import { PassRefusal } from '../../src/auth/refusals';

async function check(pass: string, overrides: Partial<PassInput>) {
  return verifyPass({ pass, loginToken: LOGIN_TOKEN, signingKey: env.SESSION_SIGNING_KEY, revocations: env.SESSION_CACHE, nowMs: NOW, ...overrides });
}

describe('verifyPass', () => {
  beforeEach(async () => {
    const listed = await env.SESSION_CACHE.list();
    await Promise.all(listed.keys.map((key) => env.SESSION_CACHE.delete(key.name)));
  });

  it('accepts a version 6 pass for its own login token', async () => {
    const verdict = await check(await signedPass(operationsClaims({}), {}), {});
    expect(verdict.ok && verdict.claims.companies).toEqual([1]);
  });

  it('accepts a newer pass version, so an ERP version bump does not lock users out', async () => {
    expect((await check(await signedPass(operationsClaims({ v: 9 }), { added_later: true }), {})).ok).toBe(true);
  });

  it('refuses a version 5 pass, which has no company list', async () => {
    expect(await check(await signedPass(operationsClaims({ v: 5 }), {}), {})).toEqual({ ok: false, reason: PassRefusal.OLD_VERSION });
  });

  it('refuses a pass without a company list', async () => {
    expect(await check(await signedPass(operationsClaims({}), { companies: undefined }), {})).toEqual({ ok: false, reason: PassRefusal.MALFORMED });
  });

  it('reads the position group into the enum', async () => {
    const verdict = await check(await signedPass(operationsClaims({}), { position_policy: { cohort: 'sales', can_write_config: false, profile: 'rep' } }), {});
    expect(verdict.ok && verdict.claims.position_policy).toEqual({ cohort: PositionCohort.SALES });
  });

  it('refuses a pass with an unknown position group', async () => {
    expect(await check(await signedPass(operationsClaims({}), { position_policy: { cohort: 'manager' } }), {})).toEqual({ ok: false, reason: PassRefusal.MALFORMED });
  });

  it('refuses a pass without scm_config_writer (erp-02)', async () => {
    expect(await check(await signedPass(operationsClaims({}), { scm_config_writer: undefined }), {})).toEqual({ ok: false, reason: PassRefusal.MALFORMED });
  });

  it('refuses a pass sent with another login token', async () => {
    expect(await check(await signedPass(operationsClaims({}), {}), { loginToken: 'someone-elses-token' })).toEqual({ ok: false, reason: PassRefusal.WRONG_SESSION });
  });

  it('refuses a request with no pass or no login token', async () => {
    const pass = await signedPass(operationsClaims({}), {});
    expect(await check('', {})).toEqual({ ok: false, reason: PassRefusal.NO_PASS });
    expect(await check(pass, { loginToken: '' })).toEqual({ ok: false, reason: PassRefusal.NO_TOKEN });
  });

  it('refuses a pass issued before the user was signed out everywhere', async () => {
    await env.SESSION_CACHE.put('sess:revoked-uid:42', String(NOW - 1_000));
    expect(await check(await signedPass(operationsClaims({}), {}), {})).toEqual({ ok: false, reason: PassRefusal.REVOKED });
  });

  it('refuses a pass issued before its session was signed out', async () => {
    await env.SESSION_CACHE.put(`sess:revoked-sid:${await sessionIdFor(LOGIN_TOKEN)}`, String(NOW - 1_000));
    expect(await check(await signedPass(operationsClaims({}), {}), {})).toEqual({ ok: false, reason: PassRefusal.REVOKED });
  });

  it('accepts a pass issued after the sign-out', async () => {
    await env.SESSION_CACHE.put('sess:revoked-uid:42', String(NOW - 120_000));
    expect((await check(await signedPass(operationsClaims({}), {}), {})).ok).toBe(true);
  });
});

describe('passIsRevoked', () => {
  it('lets the request through when the revocation store fails, as the ERP does', async () => {
    const failing = { get: () => Promise.reject(new Error('kv down')) } as unknown as KVNamespace;
    expect(await passIsRevoked(failing, { uid: 42, sid: 'abc', iat: NOW })).toBe(false);
  });
});

describe('sessionIdFor', () => {
  it('matches the ERP: first 12 bytes of SHA-256 as hex', async () => {
    expect(await sessionIdFor('abc')).toBe('ba7816bf8f01cfea414140de');
  });
});
