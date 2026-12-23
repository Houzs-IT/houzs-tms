const signingKey = (secret: string) =>
  crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

const fromHex = (hex: string) => (/^([0-9a-f]{2})+$/.test(hex) ? Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16)) : null);

/** The HMAC-SHA256 of a text, in lower-case hex. */
export async function hmacHex(text: string, secret: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', await signingKey(secret), new TextEncoder().encode(text))));
}

/** Whether `hex` is the HMAC-SHA256 of the text, compared in constant time. */
export async function hmacMatches(hex: string, text: string, secret: string): Promise<boolean> {
  const signature = fromHex(hex);
  if (signature === null) return false;
  return crypto.subtle.verify('HMAC', await signingKey(secret), signature, new TextEncoder().encode(text));
}
