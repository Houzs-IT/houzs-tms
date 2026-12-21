import type { MiddlewareHandler } from 'hono';
import { courierAccess, CourierNeed } from './access';
import { verifyPass, type PassClaims } from './pass';
import { AuthErrorCode } from './refusals';

export interface AuthBindings {
  SESSION_SIGNING_KEY: string | undefined;
  SESSION_CACHE: KVNamespace;
}

export interface AuthVariables {
  user: PassClaims;
  companyId: number;
}

const MIN_SIGNING_KEY_LENGTH = 16;
const COMPANY_ID = /^[1-9][0-9]{0,17}$/;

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
    if (!verdict.ok) {
      return c.json({ error: AuthErrorCode.SESSION_EXPIRED, message: 'Your session has expired. Please sign in again.', reason: verdict.reason }, 401);
    }

    const companyHeader = c.req.header('X-Company-Id') ?? '';
    const companyId = COMPANY_ID.test(companyHeader) ? Number(companyHeader) : null;
    if (companyId === null || !verdict.claims.companies.includes(companyId)) {
      return c.json({ error: AuthErrorCode.NOT_YOUR_COMPANY, message: 'You do not have access to this company.' }, 403);
    }

    const access = courierAccess(verdict.claims, need);
    if (!access.ok) {
      return c.json({ error: AuthErrorCode.FORBIDDEN, message: 'You do not have access to courier shipments.', reason: access.reason }, 403);
    }

    c.set('user', verdict.claims);
    c.set('companyId', companyId);
    await next();
  };
}
