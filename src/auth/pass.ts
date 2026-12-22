import type { PassCompany } from './company';
import { PassRefusal, PositionCohort, checkPass, toPositionCohort, type RevocationStore } from '@houzs-it/auth';

/** D9: the first ERP pass version that carries `companies`. Newer versions are accepted: the ERP raises the version whenever it adds an access field, and the TMS reads only the fields below. */
export const MIN_PASS_CLAIMS_VERSION = 6;

export interface PositionPolicyRow {
  cohort: PositionCohort;
}

/** The part of the ERP session pass the TMS reads. `origin` is how the session was opened: `null` for an ordinary sign-in. */
export interface PassClaims {
  v: number;
  uid: number;
  sid: string;
  iat: number;
  companies: PassCompany[];
  origin: string | null;
  permissions: string[];
  page_access: Record<string, string>;
  position_name: string | null;
  department_name: string | null;
  position_policy: PositionPolicyRow | null;
  position_capabilities: string[];
  scm_l2_configured: boolean;
  scm_finance_configured: boolean;
  scm_config_writer: boolean;
}

export type PassVerdict =
  | { ok: true; claims: PassClaims }
  | { ok: false; reason: PassRefusal };

const isString = (value: unknown): value is string => typeof value === 'string';
const isStringOrNull = (value: unknown): value is string | null => value === null || typeof value === 'string';
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);
function isCompany(value: unknown): value is PassCompany {
  if (typeof value !== 'object' || value === null) return false;
  const { id, code } = value as Record<string, unknown>;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 && isString(code) && code !== '';
}

const isCompanies = (value: unknown): value is PassCompany[] => Array.isArray(value) && value.every(isCompany);
const isLevelMap = (value: unknown): value is Record<string, string> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(isString);

type PolicyRead = { ok: true; row: PositionPolicyRow | null } | { ok: false };

function readPolicyRow(value: unknown): PolicyRead {
  if (value === null) return { ok: true, row: null };
  if (typeof value !== 'object') return { ok: false };
  const { cohort: rawCohort } = value as Record<string, unknown>;
  const cohort = toPositionCohort(isString(rawCohort) ? rawCohort : undefined);
  if (cohort === undefined) return { ok: false };
  return { ok: true, row: { cohort } };
}

function readClaims(raw: { v: number; uid: number; sid: string; iat: number } & Record<string, unknown>): PassClaims | null {
  const { v, uid, sid, iat, companies, origin, permissions, page_access, position_name, department_name, position_policy, position_capabilities, scm_l2_configured, scm_finance_configured, scm_config_writer } = raw;
  const policy = readPolicyRow(position_policy);
  const shapeOk =
    policy.ok &&
    isCompanies(companies) &&
    isStringOrNull(origin) &&
    isStringArray(permissions) &&
    isLevelMap(page_access) &&
    isStringOrNull(position_name) &&
    isStringOrNull(department_name) &&
    isStringArray(position_capabilities) &&
    typeof scm_l2_configured === 'boolean' &&
    typeof scm_finance_configured === 'boolean' &&
    typeof scm_config_writer === 'boolean';
  if (!shapeOk) return null;
  return { v, uid, sid, iat, companies, origin, permissions, page_access, position_name, department_name, position_policy: policy.row, position_capabilities, scm_l2_configured, scm_finance_configured, scm_config_writer };
}

export interface PassInput {
  pass: string;
  loginToken: string;
  signingKey: string;
  revocations: RevocationStore;
  nowMs: number;
}

/** D8, D11: check the ERP pass locally with `@houzs-it/auth`, version 6 or newer, then read the fields the TMS uses. */
export async function verifyPass(input: PassInput): Promise<PassVerdict> {
  const checked = await checkPass({ ...input, minVersion: MIN_PASS_CLAIMS_VERSION });
  if (!checked.ok) return checked;
  const claims = readClaims(checked.claims);
  if (!claims) return { ok: false, reason: PassRefusal.MALFORMED };
  return { ok: true, claims };
}
