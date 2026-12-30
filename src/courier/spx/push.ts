import { PushOutcome, type PushReading, type PushRequest } from '../courier';
import { isRecord, parsedJson, textOf } from '../json';
import { isSignedBySpx, type SpxAccount } from './client';
import { actualFeeFrom, expectedDeliveryFrom, statusFrom, trackingUrlFrom } from './orders';

/** Reads SPX's tracking message, and its fee message, which has no status. The signature is checked first. */
export async function readSpxPush(request: PushRequest, account: SpxAccount): Promise<PushReading> {
  if (!(await isSignedBySpx(account, request.headers, request.body))) return { outcome: PushOutcome.BAD_SIGNATURE };
  const body = parsedJson(request.body);
  if (!isRecord(body)) return { outcome: PushOutcome.UNREADABLE };
  const orderRef = textOf(body['order_id']);
  const trackingNo = textOf(body['tracking_no']);
  const update = statusFrom(body);
  const hasUnreadableStatus = textOf(body['status_code']) !== null && update === null;
  if (orderRef === null || trackingNo === null || hasUnreadableStatus) return { outcome: PushOutcome.UNREADABLE };
  const actualFee = actualFeeFrom(body['latest_shipping_fee'], body['latest_chargeable_weight']);
  return { outcome: PushOutcome.ACCEPTED, push: { orderRef, trackingNo, update, expected: expectedDeliveryFrom(body), trackingUrl: trackingUrlFrom(body), actualFee } };
}
