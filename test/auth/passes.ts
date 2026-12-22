import { env } from 'cloudflare:workers';
import { sessionIdFor } from '@houzs-it/auth';
import type { PassCompany } from '../../src/auth/company';
import type { PassClaims } from '../../src/auth/pass';

const TEST_SIGNING_KEY = env.SESSION_SIGNING_KEY;

const encoder = new TextEncoder();

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function signToken(payload: unknown, key: string): Promise<string> {
  const payloadPart = base64Url(encoder.encode(JSON.stringify(payload)));
  const hmacKey = await crypto.subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, encoder.encode(`hst1.${payloadPart}`)));
  return `hst1.${payloadPart}.${base64Url(signature)}`;
}

export const NOW = 1_800_000_000_000;
export const LOGIN_TOKEN = 'login-token-for-tests';

export const HOUZS: PassCompany = { id: 1, code: 'HOUZS' };
export const COMPANY_2990: PassCompany = { id: 2, code: '2990' };

export function operationsClaims(overrides: Partial<PassClaims>): PassClaims {
  return {
    v: 6,
    uid: 42,
    sid: '',
    iat: NOW - 60_000,
    companies: [HOUZS],
    origin: null,
    permissions: ['scm.access'],
    page_access: { 'scm.sales.delivery': 'edit' },
    position_name: 'Logistic Admin',
    department_name: 'Operations',
    position_policy: null,
    position_capabilities: [],
    scm_l2_configured: true,
    scm_finance_configured: false,
    scm_config_writer: true,
    ...overrides,
  };
}

export async function signedPass(claims: PassClaims, extra: Record<string, unknown>): Promise<string> {
  const sid = claims.sid || (await sessionIdFor(LOGIN_TOKEN));
  return signToken({ ...claims, sid, exp: NOW + 3_600_000, ...extra }, TEST_SIGNING_KEY);
}
