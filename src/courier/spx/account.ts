import type { SpxAccount } from './client';

/** Where the SPX login comes from. The address is in `wrangler.jsonc`; the rest are Cloudflare secrets, unset until SPX gives them. */
export interface SpxSettings {
  SPX_BASE_URL: string;
  SPX_APP_ID?: string | undefined;
  SPX_APP_SECRET?: string | undefined;
  SPX_USER_ID?: string | undefined;
  SPX_USER_SECRET?: string | undefined;
}

/** The SPX login, or the names of the secrets that are missing or not usable. It never includes a value. */
export function spxAccountFrom(settings: SpxSettings): { account: SpxAccount } | { missing: string[] } {
  const appId = settings.SPX_APP_ID?.trim() ?? '';
  const appSecret = settings.SPX_APP_SECRET?.trim() ?? '';
  const userId = Number(settings.SPX_USER_ID?.trim() ?? '');
  const userSecret = settings.SPX_USER_SECRET?.trim() ?? '';
  const missing: string[] = [];
  if (!/^\d+$/.test(appId)) missing.push('SPX_APP_ID');
  if (appSecret === '') missing.push('SPX_APP_SECRET');
  if (!Number.isSafeInteger(userId) || userId <= 0) missing.push('SPX_USER_ID');
  if (userSecret === '') missing.push('SPX_USER_SECRET');
  return missing.length > 0 ? { missing } : { account: { baseUrl: settings.SPX_BASE_URL, appId, appSecret, userId, userSecret } };
}
