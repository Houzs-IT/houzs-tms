const PREFIX = 'hst1.';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type TokenVerdict =
  | { ok: true; claims: Record<string, unknown> }
  | { ok: false; reason: 'not-signed' | 'malformed' | 'bad-signature' | 'expired' };

function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> | null {
  try {
    const padding = text.length % 4 === 0 ? '' : '='.repeat(4 - (text.length % 4));
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + padding);
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/** Verify an ERP `hst1.` token: HMAC-SHA256 over `hst1.<payload>`, `exp` in ms. Mirrors Houzs-ERP backend/src/services/session-token.ts (D11). */
export async function verifySessionToken(token: string, secret: string, nowMs: number): Promise<TokenVerdict> {
  if (!token.startsWith(PREFIX)) return { ok: false, reason: 'not-signed' };
  const rest = token.slice(PREFIX.length);
  const dot = rest.lastIndexOf('.');
  if (dot <= 0 || dot === rest.length - 1) return { ok: false, reason: 'malformed' };
  const payloadPart = rest.slice(0, dot);
  const signature = base64UrlDecode(rest.slice(dot + 1));
  const payload = base64UrlDecode(payloadPart);
  if (!signature || !payload) return { ok: false, reason: 'malformed' };

  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify('HMAC', key, signature, encoder.encode(PREFIX + payloadPart));
  if (!valid) return { ok: false, reason: 'bad-signature' };

  let claims: unknown;
  try {
    claims = JSON.parse(decoder.decode(payload));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (typeof claims !== 'object' || claims === null) return { ok: false, reason: 'malformed' };
  const exp = (claims as { exp?: unknown }).exp;
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return { ok: false, reason: 'malformed' };
  if (nowMs >= exp) return { ok: false, reason: 'expired' };
  return { ok: true, claims: claims as Record<string, unknown> };
}
