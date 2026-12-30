import type { MiddlewareHandler } from 'hono';
import { PassRefusal, type RevocationReader } from '@houzs-it/auth';
import { courierAccess, CourierNeed } from './access';
import { CompanyRefusal, resolveCompany } from './company';
import { verifyPass, type PassClaims } from './pass';
import { AuthErrorCode } from './refusals';

export interface AuthBindings {
  SESSION_SIGNING_KEY: string | undefined;
  SESSION_CACHE: RevocationReader;
}

export interface AuthVariables {
  user: PassClaims;
  companyId: number;
}

/** A shorter signing key counts as not set up. */
export const MIN_SIGNING_KEY_LENGTH = 16;

const NOT_FIXED_BY_A_NEW_PASS: ReadonlySet<PassRefusal> = new Set([PassRefusal.OLD_VERSION, PassRefusal.MALFORMED]);

const ALLOWED_ORIGINS: ReadonlySet<string | null> = new Set([null, 'pos']);

const ERP_RESTRICTED_ORIGINS: ReadonlyMap<string, { error: AuthErrorCode; message: string }> = new Map([
  ['field', { error: AuthErrorCode.FIELD_SESSION_SCOPE, message: 'A crew PIN sign-in cannot open courier screens.' }],
  ['password_change', { error: AuthErrorCode.PASSWORD_CHANGE_REQUIRED, message: 'Please choose a new password before continuing.' }],
  ['pos_ai', { error: AuthErrorCode.POS_AI_SESSION_SCOPE, message: 'An AI connector sign-in cannot open courier screens.' }],
]);

/** D7, D8, D9, D10: a signed-in user with a current ERP pass, acting for a company in the pass, with the access `need` asks for. */
export function requireCourierAccess(need: CourierNeed): MiddlewareHandler<{ Bindings: AuthBindings; Variables: AuthVariables }> {
  return async (c, next) => {
    const signingKey = c.env.SESSION_SIGNING_KEY;
    if (signingKey === undefined || signingKey.length < MIN_SIGNING_KEY_LENGTH) {
      return c.json({ error: AuthErrorCode.AUTH_NOT_CONFIGURED, message: 'The TMS cannot check sign-ins yet. IT has been told.' }, 503);
    }
    const authorization = c.req.header('Authorization') ?? '';
    const verdict = await verifyPass({
      pass: c.req.header('X-Session-Pass') ?? '',
      loginToken: authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : '',
      signingKey,
      revocations: c.env.SESSION_CACHE,
      nowMs: Date.now(),
    });
    if (!verdict.ok && NOT_FIXED_BY_A_NEW_PASS.has(verdict.reason)) {
      return c.json({ error: AuthErrorCode.PASS_NOT_SUPPORTED, message: 'Courier is not available yet, please contact IT.', reason: verdict.reason }, 503);
    }
    if (!verdict.ok) {
      return c.json({ error: AuthErrorCode.SESSION_EXPIRED, message: 'Your session has expired. Please sign in again.', reason: verdict.reason }, 401);
    }

    const restricted = ERP_RESTRICTED_ORIGINS.get(verdict.claims.origin ?? '');
    if (restricted) return c.json(restricted, 403);
    if (!ALLOWED_ORIGINS.has(verdict.claims.origin)) {
      return c.json({ error: AuthErrorCode.SIGN_IN_NOT_SUPPORTED, message: 'This kind of sign-in cannot open courier screens.' }, 403);
    }

    const company = resolveCompany({
      companies: verdict.claims.companies,
      companyIdOrCode: c.req.header('X-Company-Id') ?? '',
      erpSiteHost: c.req.header('X-Forwarded-Host') ?? '',
    });
    if (!company.ok && company.reason === CompanyRefusal.PICK_ONE) {
      return c.json({ error: AuthErrorCode.PICK_A_COMPANY, message: 'Please pick a company first.' }, 400);
    }
    if (!company.ok) {
      return c.json({ error: AuthErrorCode.NOT_YOUR_COMPANY, message: 'You do not have access to this company.' }, 403);
    }

    const access = courierAccess(verdict.claims, need);
    if (!access.ok) {
      return c.json({ error: AuthErrorCode.FORBIDDEN, message: 'You do not have access to courier shipments.', reason: access.reason }, 403);
    }

    c.set('user', verdict.claims);
    c.set('companyId', company.companyId);
    await next();
  };
}
