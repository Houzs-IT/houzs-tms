/** The `error` code of a refusal that is not about sign-in or access. */
export enum ApiErrorCode {
  INVALID_QUERY = 'invalid_query',
  DATABASE_NOT_CONFIGURED = 'database_not_configured',
  SERVER_ERROR = 'server_error',
}

/** What to log about an error. A failed query's own message is left out, because it holds what the user typed. */
export function errorForLog(error: Error): { name: string; code: string | null; reason: string } {
  const cause = error.cause instanceof Error ? error.cause : null;
  const code = cause !== null && 'code' in cause && typeof cause.code === 'string' ? cause.code : null;
  return { name: error.name, code, reason: cause === null ? error.message : cause.message };
}
