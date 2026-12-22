import { PushOutcome, type PushReading, type PushRequest } from '../courier';
import { FAKE_STATUSES } from './statuses';

/** The header that carries the fake courier's signature of the raw body. */
export const FAKE_SIGNATURE_HEADER = 'x-fake-signature';

/** The JSON body of a fake push. */
export interface FakePushBody {
  orderRef: string;
  trackingNo: string;
  statusCode: string;
  occurredAt: string;
  feeSen: number | null;
  billedWeightG: number | null;
}

const signingKey = (secret: string) =>
  crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

const fromHex = (hex: string) => (/^([0-9a-f]{2})+$/.test(hex) ? Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16)) : null);

/** Signs a body the way the fake courier's webhook does. */
export async function signedFakePush(body: string, secret: string): Promise<PushRequest> {
  const signature = await crypto.subtle.sign('HMAC', await signingKey(secret), new TextEncoder().encode(body));
  return { headers: new Headers({ [FAKE_SIGNATURE_HEADER]: toHex(new Uint8Array(signature)) }), body };
}

async function signatureMatches(request: PushRequest, secret: string): Promise<boolean> {
  const signature = fromHex(request.headers.get(FAKE_SIGNATURE_HEADER) ?? '');
  if (signature === null) return false;
  return crypto.subtle.verify('HMAC', await signingKey(secret), signature, new TextEncoder().encode(request.body));
}

const isNumberOrNull = (value: unknown) => value === null || typeof value === 'number';

function isFakePushBody(value: unknown): value is FakePushBody {
  if (typeof value !== 'object' || value === null) return false;
  const fields = value as Partial<Record<keyof FakePushBody, unknown>>;
  return (
    typeof fields.orderRef === 'string' &&
    typeof fields.trackingNo === 'string' &&
    typeof fields.statusCode === 'string' &&
    typeof fields.occurredAt === 'string' &&
    !Number.isNaN(Date.parse(fields.occurredAt)) &&
    isNumberOrNull(fields.feeSen) &&
    isNumberOrNull(fields.billedWeightG)
  );
}

function parsedJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** Checks the signature first, then reads the push. */
export async function readFakePush(request: PushRequest, secret: string): Promise<PushReading> {
  if (!(await signatureMatches(request, secret))) return { outcome: PushOutcome.BAD_SIGNATURE };
  const body = parsedJson(request.body);
  if (!isFakePushBody(body)) return { outcome: PushOutcome.UNREADABLE };
  return {
    outcome: PushOutcome.ACCEPTED,
    push: {
      orderRef: body.orderRef,
      trackingNo: body.trackingNo,
      update: {
        status: FAKE_STATUSES.get(body.statusCode)?.status ?? null,
        statusCode: body.statusCode,
        occurredAt: new Date(body.occurredAt),
        raw: body,
      },
      actualFee: body.feeSen === null || body.billedWeightG === null ? null : { feeSen: body.feeSen, billedWeightG: body.billedWeightG },
    },
  };
}
