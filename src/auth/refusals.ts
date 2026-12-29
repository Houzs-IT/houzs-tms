/** Why the access rule (D10) refused. Sent to the frontend as `reason` on a 403. */
export enum AccessRefusal {
  SALES_STAFF = 'sales_staff',
  NO_SCM_ACCESS = 'no_scm_access',
  NEEDS_COURIER_VIEW = 'needs_courier_view',
  NEEDS_COURIER_MANAGE = 'needs_courier_manage',
  NEEDS_LOAD = 'needs_load',
  NEEDS_SETTINGS_READ = 'needs_settings_read',
  NEEDS_CONFIG_WRITE = 'needs_config_write',
}

/** The `error` code of an auth refusal. */
export enum AuthErrorCode {
  AUTH_NOT_CONFIGURED = 'auth_not_configured',
  SESSION_EXPIRED = 'session_expired',
  PASS_NOT_SUPPORTED = 'pass_not_supported',
  FIELD_SESSION_SCOPE = 'field_session_scope',
  PASSWORD_CHANGE_REQUIRED = 'password_change_required',
  POS_AI_SESSION_SCOPE = 'pos_ai_session_scope',
  SIGN_IN_NOT_SUPPORTED = 'sign_in_not_supported',
  PICK_A_COMPANY = 'pick_a_company',
  NOT_YOUR_COMPANY = 'not_your_company',
  FORBIDDEN = 'forbidden',
}
