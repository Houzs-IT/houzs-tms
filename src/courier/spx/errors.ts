import { CourierErrorKind, type CourierFailure } from '../courier';
import { textOf, type JsonRecord } from '../json';

/** The SPX error codes the adapter acts on. */
export enum SpxErrorCode {
  REPEATED_REQUEST = '1002',
  BAD_PARAMETER = '11001',
  CREATE_RESULT_UNKNOWN = '13102',
  DUPLICATE_ORDER_ID = '13103',
  NO_ACTUAL_FEE = '13151',
  NOT_FOUND = '13251',
}

/** Why SPX did not do something. `mayHaveHappened` is true when it could have done it all the same. */
export interface SpxRefusal {
  failure: CourierFailure;
  mayHaveHappened: boolean;
}

const PURCHASING_CAN_FIX: [message: string, codes: number[]][] = [
  ['The parcel is too heavy for SPX. Check the weight and size, or split the parcel.', [10001, 10064, 10083]],
  ['The parcel is too light for SPX. Check the weight and size.', [10082]],
  ['One side of the parcel is too long for SPX. Split the parcel.', [10084, 10085, 10086]],
  ['This pickup time is no longer available. Pick another slot.', [10013, 10038, 10039, 10040, 10056, 10080, 10081]],
  ['SPX does not deliver to this customer address. Check the address and postcode.', [10016, 10019, 10026, 10059, 10071, 10075]],
  ['The customer postcode is not valid. Check the postcode.', [10028]],
  ['The customer name, phone or address is missing or not valid.', [10035, 10051, 10079]],
  ['SPX does not pick up from this sender address. Check the sender address in the courier settings.', [10014, 10018, 10024, 10025, 10070, 10074]],
  ['The sender postcode or address is not valid. Check the courier settings.', [10027, 10034, 10037]],
  ['SPX has no service between the sender and this customer address. Check both addresses.', [10011, 10021, 10022, 10023, 10033, 10062, 10065, 10066, 10067, 10068, 10069]],
  ['SPX does not carry this kind of item.', [10050]],
  ['Only a parcel still waiting for pickup can be cancelled.', [10058, 13002]],
  ['SPX has no parcel with this number.', [13251]],
];

const IT_MUST_FIX: [message: string, codes: number[]][] = [
  ['SPX refused our login. IT needs to check the SPX keys.', [1001, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 12051, 12052]],
  ['SPX could not read our request. IT needs to check it.', [11001]],
  ['SPX has already received this request.', [1002]],
  ['SPX has an internal problem. Try again later.', [99001, 99002, 99003, 99004]],
  ['The courier already has an order with this reference.', [13103]],
  ['SPX could not cancel this order.', [13000, 13001]],
  ['SPX could not work out the fee.', [13050, 13051, 10020, 10060, 10061, 10076]],
  ['SPX could not create this order.', [13101, 13102]],
  ['SPX has no actual fee for this parcel.', [13151]],
  ['SPX could not make this label.', [13200, 13201, 10049]],
  ['SPX could not give its pickup times.', [13301]],
];

const MEANINGS = new Map<string, { kind: CourierErrorKind; message: string }>([
  ...PURCHASING_CAN_FIX.flatMap(([message, codes]) => codes.map((code) => [String(code), { kind: CourierErrorKind.DATA, message }] as const)),
  ...IT_MUST_FIX.flatMap(([message, codes]) => codes.map((code) => [String(code), { kind: CourierErrorKind.SYSTEM, message }] as const)),
]);

const UNKNOWN_CODE = { kind: CourierErrorKind.SYSTEM, message: 'SPX refused this with an error we do not know. IT needs to check it.' };

const CODES_AFTER_WHICH_IT_MAY_EXIST = new Set<string>([
  SpxErrorCode.REPEATED_REQUEST,
  SpxErrorCode.CREATE_RESULT_UNKNOWN,
  SpxErrorCode.DUPLICATE_ORDER_ID,
]);

const isInternalError = (code: string) => /^99\d{3}$/.test(code);

/** A failure with no SPX code behind it. */
export const systemFailure = (message: string, rawReply: unknown): CourierFailure => ({ kind: CourierErrorKind.SYSTEM, message, rawCode: null, rawReply });

/** A problem found before anything is sent to SPX. */
export const dataFailure = (message: string): CourierFailure => ({ kind: CourierErrorKind.DATA, message, rawCode: null, rawReply: null });

/** What an SPX error means: from a whole reply, or from one entry of its `fail_list`. */
export function refusalFrom(reply: JsonRecord): SpxRefusal {
  const code = textOf(reply['ret_code']);
  const { kind, message } = MEANINGS.get(code ?? '') ?? UNKNOWN_CODE;
  const rawReply = { ret_code: reply['ret_code'], message: reply['message'], debug_msg: reply['debug_msg'] };
  return {
    failure: { kind, message, rawCode: code, rawReply },
    mayHaveHappened: code === null || isInternalError(code) || CODES_AFTER_WHICH_IT_MAY_EXIST.has(code),
  };
}
