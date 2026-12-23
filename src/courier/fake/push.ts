import { PushOutcome, type PushReading, type PushRequest } from '../courier';
import { hmacHex, hmacMatches } from '../hmac';
import { parsedJson } from '../json';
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

/** Signs a body the way the fake courier's webhook does. */
export async function signedFakePush(body: string, secret: string): Promise<PushRequest> {
  return { headers: new Headers({ [FAKE_SIGNATURE_HEADER]: await hmacHex(body, secret) }), body };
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

/** Checks the signature first, then reads the push. */
export async function readFakePush(request: PushRequest, secret: string): Promise<PushReading> {
  if (!(await hmacMatches(request.headers.get(FAKE_SIGNATURE_HEADER) ?? '', request.body, secret))) return { outcome: PushOutcome.BAD_SIGNATURE };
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
