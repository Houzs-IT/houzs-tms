import type { Context } from 'hono';
import type { AuthBindings, AuthVariables } from '../auth/middleware';
import type { DatabaseBindings } from '../db/client';
import { ErpCalls } from '../erp/calls';
import { ErpFailure, erpClientFrom, type ErpBindings, type ErpClient } from '../erp/client';
import { ApiErrorCode, NOT_AVAILABLE } from './errors';

/** What an endpoint that needs the database and the ERP runs with. */
export interface ConnectedEnv {
  Bindings: AuthBindings & DatabaseBindings & ErpBindings;
  Variables: AuthVariables;
}

/** The database and the ERP for the signed-in user, or which of them is not set up. */
export function connections<Env extends ConnectedEnv>(c: Context<Env>): { erp: ErpClient; connectionString: string } | { missing: ApiErrorCode } {
  const database = c.env.HYPERDRIVE;
  if (database === undefined) return { missing: ApiErrorCode.DATABASE_NOT_CONFIGURED };
  const erp = erpClientFrom(c.env, { companyId: c.get('companyId'), actingUser: String(c.get('user').uid) }, new ErpCalls());
  if (erp === null) return { missing: ApiErrorCode.ERP_NOT_CONFIGURED };
  return { erp, connectionString: database.connectionString };
}

/** The answer when the ERP gave nothing: IT must fix a refusal, and staff can try again after no answer. */
export function erpFailureJson(failure: ErpFailure.REFUSED | ErpFailure.NO_ANSWER, noAnswerMessage: string) {
  if (failure === ErpFailure.REFUSED) return { error: ApiErrorCode.ERP_REFUSED, message: NOT_AVAILABLE };
  return { error: ApiErrorCode.ERP_UNAVAILABLE, message: noAnswerMessage };
}
