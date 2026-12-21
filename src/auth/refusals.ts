/** Why a session pass was refused. Sent to the frontend as `reason` on a 401. */
export enum PassRefusal {
  NO_PASS = 'no_pass',
  NO_TOKEN = 'no_token',
  NOT_SIGNED = 'not_signed',
  MALFORMED = 'malformed',
  BAD_SIGNATURE = 'bad_signature',
  EXPIRED = 'expired',
  OLD_VERSION = 'old_version',
  WRONG_SESSION = 'wrong_session',
  REVOKED = 'revoked',
}

/** Why the access rule (D10) refused. Sent to the frontend as `reason` on a 403. */
export enum AccessRefusal {
  SALES_STAFF = 'sales_staff',
  NO_SCM_ACCESS = 'no_scm_access',
  NEEDS_VIEW = 'needs_view',
  NEEDS_EDIT = 'needs_edit',
  NEEDS_CONFIG_WRITE = 'needs_config_write',
}

/** The `error` code of an auth refusal. */
export enum AuthErrorCode {
  AUTH_NOT_CONFIGURED = 'auth_not_configured',
  SESSION_EXPIRED = 'session_expired',
  NOT_YOUR_COMPANY = 'not_your_company',
  FORBIDDEN = 'forbidden',
}
