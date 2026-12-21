import { verifySessionToken } from './session-token';

/** D9: the first ERP pass version that carries `companies`. Newer versions are accepted: the ERP raises the version whenever it adds an access field, and the TMS reads only the fields below. */
export const MIN_PASS_CLAIMS_VERSION = 6;

export type PositionCohort = 'god' | 'full' | 'restricted' | 'sales';

export interface PositionPolicyRow {
  cohort: PositionCohort;
  can_write_config: boolean;
}

/** The part of the ERP session pass the TMS reads. */
export interface PassClaims {
  v: number;
  uid: number;
  sid: string;
  iat: number;
  companies: number[];
  permissions: string[];
  page_access: Record<string, string>;
  position_name: string | null;
  department_name: string | null;
  position_policy: PositionPolicyRow | null;
  position_capabilities: string[];
  scm_l2_configured: boolean;
  scm_finance_configured: boolean;
}

export type PassVerdict =
  | { ok: true; claims: PassClaims }
  | { ok: false; reason: 'no-pass' | 'no-token' | 'not-signed' | 'malformed' | 'bad-signature' | 'expired' | 'old-version' | 'wrong-session' | 'revoked' };

const isString = (value: unknown): value is string => typeof value === 'string';
const isStringOrNull = (value: unknown): value is string | null => value === null || typeof value === 'string';
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);
const isCompanyIds = (value: unknown): value is number[] => Array.isArray(value) && value.every((id) => Number.isSafeInteger(id) && id > 0);
const isLevelMap = (value: unknown): value is Record<string, string> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(isString);
const COHORTS: readonly string[] = ['god', 'full', 'restricted', 'sales'];
const isPolicyRow = (value: unknown): value is PositionPolicyRow | null => {
  if (value === null) return true;
  if (typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return isString(row.cohort) && COHORTS.includes(row.cohort) && typeof row.can_write_config === 'boolean';
};

function readClaims(raw: Record<string, unknown>): PassClaims | null {
  const { v, uid, sid, iat, companies, permissions, page_access, position_name, department_name, position_policy, position_capabilities, scm_l2_configured, scm_finance_configured } = raw;
  const shapeOk =
    typeof v === 'number' &&
    Number.isSafeInteger(uid) &&
    isString(sid) &&
    typeof iat === 'number' &&
    isCompanyIds(companies) &&
    isStringArray(permissions) &&
    isLevelMap(page_access) &&
    isStringOrNull(position_name) &&
    isStringOrNull(department_name) &&
    isPolicyRow(position_policy) &&
    isStringArray(position_capabilities) &&
    typeof scm_l2_configured === 'boolean' &&
    typeof scm_finance_configured === 'boolean';
  if (!shapeOk) return null;
  return { v, uid: uid as number, sid, iat, companies, permissions, page_access, position_name, department_name, position_policy, position_capabilities, scm_l2_configured, scm_finance_configured };
}

/** The ERP's session id for a login token: SHA-256, first 12 bytes as hex. Mirrors Houzs-ERP services/session-revocation.ts `sidFor`. */
export async function sessionIdFor(loginToken: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(loginToken)));
  return Array.from(digest.subarray(0, 12), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** True when the ERP revoked this pass (logout, role change). Fails open on a KV error, as the ERP does. */
export async function passIsRevoked(revocations: KVNamespace, claims: Pick<PassClaims, 'uid' | 'sid' | 'iat'>): Promise<boolean> {
  try {
    const [userRevokedAt, sessionRevokedAt] = await Promise.all([
      revocations.get(`sess:revoked-uid:${String(claims.uid)}`),
      revocations.get(`sess:revoked-sid:${claims.sid}`),
    ]);
    const after = (stamp: string | null) => stamp !== null && Number(stamp) > 0 && claims.iat < Number(stamp);
    return after(userRevokedAt) || after(sessionRevokedAt);
  } catch {
    return false;
  }
}

export interface PassInput {
  pass: string;
  loginToken: string;
  signingKey: string;
  revocations: KVNamespace;
  nowMs: number;
}

/** D8: check the ERP pass locally. The pass must be signed, current, version 6 or newer, belong to the login token it came with, and not be revoked. */
export async function verifyPass(input: PassInput): Promise<PassVerdict> {
  if (!input.pass) return { ok: false, reason: 'no-pass' };
  if (!input.loginToken) return { ok: false, reason: 'no-token' };
  const token = await verifySessionToken(input.pass, input.signingKey, input.nowMs);
  if (!token.ok) return token;
  const version = token.claims.v;
  if (typeof version !== 'number' || version < MIN_PASS_CLAIMS_VERSION) return { ok: false, reason: 'old-version' };
  const claims = readClaims(token.claims);
  if (!claims) return { ok: false, reason: 'malformed' };
  if (claims.sid !== (await sessionIdFor(input.loginToken))) return { ok: false, reason: 'wrong-session' };
  if (await passIsRevoked(input.revocations, claims)) return { ok: false, reason: 'revoked' };
  return { ok: true, claims };
}
