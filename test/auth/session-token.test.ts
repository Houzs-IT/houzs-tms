import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { verifySessionToken } from '../../src/auth/session-token';
import { NOW, signToken } from './passes';
import { PassRefusal } from '../../src/auth/refusals';

const TEST_SIGNING_KEY = env.SESSION_SIGNING_KEY;

describe('verifySessionToken', () => {
  it('accepts a token signed with the key and not yet expired', async () => {
    const token = await signToken({ exp: NOW + 1, uid: 7 }, TEST_SIGNING_KEY);
    expect(await verifySessionToken(token, TEST_SIGNING_KEY, NOW)).toEqual({ ok: true, claims: { exp: NOW + 1, uid: 7 } });
  });

  it('refuses a token signed with another key', async () => {
    const token = await signToken({ exp: NOW + 1 }, 'some-other-key-of-enough-length');
    expect(await verifySessionToken(token, TEST_SIGNING_KEY, NOW)).toEqual({ ok: false, reason: PassRefusal.BAD_SIGNATURE });
  });

  it('refuses a token at its expiry time', async () => {
    const token = await signToken({ exp: NOW }, TEST_SIGNING_KEY);
    expect(await verifySessionToken(token, TEST_SIGNING_KEY, NOW)).toEqual({ ok: false, reason: PassRefusal.EXPIRED });
  });

  it('refuses a token with no expiry', async () => {
    const token = await signToken({ uid: 7 }, TEST_SIGNING_KEY);
    expect(await verifySessionToken(token, TEST_SIGNING_KEY, NOW)).toEqual({ ok: false, reason: PassRefusal.MALFORMED });
  });

  it('refuses a token whose payload was changed after signing', async () => {
    const token = await signToken({ exp: NOW + 1, uid: 7 }, TEST_SIGNING_KEY);
    const [prefix, , signature] = token.split('.');
    const forged = btoa(JSON.stringify({ exp: NOW + 1, uid: 1 })).replace(/=+$/, '');
    expect(await verifySessionToken(`${String(prefix)}.${forged}.${String(signature)}`, TEST_SIGNING_KEY, NOW)).toEqual({ ok: false, reason: PassRefusal.BAD_SIGNATURE });
  });

  it.each([
    ['a plain login token', 'abc123', PassRefusal.NOT_SIGNED],
    ['no signature part', 'hst1.eyJ9', PassRefusal.MALFORMED],
    ['an empty signature', 'hst1.eyJ9.', PassRefusal.MALFORMED],
    ['a signature that is not base64', 'hst1.eyJ9.!!!', PassRefusal.MALFORMED],
  ])('refuses %s', async (_label, token, reason) => {
    expect(await verifySessionToken(token, TEST_SIGNING_KEY, NOW)).toEqual({ ok: false, reason });
  });
});
