import { createHmac } from 'node:crypto';
import type { SpxAccount } from '../../src/courier/spx/client';
import type { PushRequest } from '../../src/courier/courier';

export const TEST_ACCOUNT: SpxAccount = {
  baseUrl: 'https://spx.test',
  appId: '100000',
  appSecret: 'test-app-secret',
  userId: 239404781503925,
  userSecret: 'test-user-secret',
};

export enum StandInPostcode {
  NOT_COVERED = '00001',
  LOGIN_REFUSED = '00002',
  REPLY_LOST = '00003',
}

interface StandInOrder {
  order_id: string;
  tracking_no: string;
  parcel_weight: number;
  routes: { status_code: string; timestamp: number }[];
}

interface SentOrder {
  order_id: string;
  deliver_info: { deliver_post_code: string };
  fulfillment_info: { pickup_time: number; pickup_time_range_id: number };
  parcel_info: { parcel_weight: number };
}

interface SentBody {
  user_id: number;
  user_secret: string;
  orders: SentOrder[];
  tracking_no_list?: string[];
  order_id_list?: string[];
}

const PICKUP_TIME = 1_797_926_400;
const CODES_BEFORE_CHARGING: ReadonlySet<string | undefined> = new Set(['1001', '5001', '7001']);
const LABEL_PATH = '/label';

const sign = (appId: string, timestamp: string, randomNum: string, body: string) =>
  createHmac('sha256', TEST_ACCOUNT.appSecret).update(`${appId}_${timestamp}_${randomNum}_${body}`).digest('hex');

export function signedPush(fields: Record<string, unknown>): PushRequest {
  const body = JSON.stringify(fields);
  const headers = new Headers({
    'app-id': TEST_ACCOUNT.appId,
    timestamp: '1797926400',
    'random-num': '926611981',
    'check-sign': sign(TEST_ACCOUNT.appId, '1797926400', '926611981', body),
  });
  return { headers, body };
}

const isGoingTo = (order: SentOrder, postcode: string) => order.deliver_info.deliver_post_code === postcode;

const refusal = (ret_code: number, ids: Record<string, string>) => ({ ret_code, message: 'refused', ...ids });

/** Answers like SPX's public API pages say SPX does, including its signature check. `replies` replaces the answer of one action. */
export class SpxStandIn {
  readonly requests: { action: string; body: SentBody }[] = [];
  readonly replies = new Map<string, (body: SentBody) => Response>();
  readonly #orders: StandInOrder[] = [];
  #clock = PICKUP_TIME;

  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname === LABEL_PATH) return this.replies.get('label')?.({} as SentBody) ?? new Response('%PDF-1.4 stand-in label');
    const text = await request.text();
    const header = (name: string) => request.headers.get(name) ?? '';
    if (header('check-sign') !== sign(header('app-id'), header('timestamp'), header('random-num'), text)) return this.#reply(1007, null);
    const body = JSON.parse(text) as SentBody;
    if (body.user_id !== TEST_ACCOUNT.userId || body.user_secret !== TEST_ACCOUNT.userSecret) return this.#reply(12051, null);
    const action = pathname.replace('/open/api/v1/order/', '');
    this.requests.push({ action, body });
    return this.replies.get(action)?.(body) ?? this.#answer(action, body);
  };

  move(trackingNo: string, statusCode: string): PushRequest {
    const order = this.#orders.find((stored) => stored.tracking_no === trackingNo);
    if (order === undefined) throw new Error('no such parcel');
    this.#clock += 60;
    order.routes.push({ status_code: statusCode, timestamp: this.#clock });
    const fee = CODES_BEFORE_CHARGING.has(statusCode) ? {} : { latest_shipping_fee: 9.5, latest_chargeable_weight: order.parcel_weight };
    return signedPush({ status_code: statusCode, order_id: order.order_id, tracking_no: trackingNo, timestamp: this.#clock, id: 'one', ...fee });
  }

  actions(): string[] {
    return this.requests.map(({ action }) => action);
  }

  #reply(ret_code: number, data: unknown): Response {
    return Response.json({ ret_code, message: ret_code === 0 ? 'success. ' : 'refused', data });
  }

  #answer(action: string, body: SentBody): Response {
    const orders = this.#orders;
    const find = (trackingNo: string) => orders.find((order) => order.tracking_no === trackingNo);
    const asked = body.tracking_no_list ?? [];
    const notFound = asked.filter((trackingNo) => find(trackingNo) === undefined);
    const known = asked.map((trackingNo) => find(trackingNo)).filter((order) => order !== undefined);
    const lastCode = (order: StandInOrder) => order.routes.at(-1)?.status_code;
    switch (action) {
      case 'get_pickup_time':
        return this.#reply(0, [
          { date: '23-12-2026', pickup_time: PICKUP_TIME + 86_400, slots: [{ pickup_time_range_id: 7, pickup_time_range: '10:00 - 19:00' }] },
          { date: '22-12-2026', pickup_time: PICKUP_TIME, slots: [{ pickup_time_range_id: 7, pickup_time_range: '10:00 - 19:00' }] },
        ]);
      case 'batch_check_order':
        return this.#reply(0, { orders: body.orders.map(() => ({ order_id: '', estimated_shipping_fee: 9.5 })), fail_list: [] });
      case 'batch_create_order':
        return this.#create(body.orders);
      case 'batch_search_order': {
        const refs = body.order_id_list ?? [];
        const byRef = refs.map((ref) => orders.find((order) => order.order_id === ref)).filter((order) => order !== undefined);
        const unknownRefs = refs.filter((ref) => !orders.some((order) => order.order_id === ref));
        return this.#reply(0, {
          orders: [...known, ...byRef].map((order) => ({ ...order, status_code: lastCode(order), routes: order.routes.toReversed() })),
          fail_list: [
            ...notFound.map((tracking_no) => refusal(13251, { tracking_no, order_id: '' })),
            ...unknownRefs.map((order_id) => refusal(13251, { tracking_no: '', order_id })),
          ],
        });
      }
      case 'batch_cancel_order': {
        const waiting = known.filter((order) => lastCode(order) === '1001');
        const late = known.filter((order) => lastCode(order) !== '1001');
        for (const order of waiting) order.routes.push({ status_code: '7001', timestamp: this.#clock });
        return this.#reply(0, {
          tracking_no_list: waiting.map(({ tracking_no }) => tracking_no),
          fail_list: [
            ...late.map(({ tracking_no }) => refusal(13002, { tracking_no })),
            ...notFound.map((tracking_no) => refusal(13001, { tracking_no })),
          ],
        });
      }
      case 'batch_get_shipping_label': {
        const unprintable = asked.filter((trackingNo) => {
          const order = find(trackingNo);
          return order === undefined || lastCode(order) === '7001';
        });
        return this.#reply(0, {
          awb_link: unprintable.length === asked.length ? '' : `${TEST_ACCOUNT.baseUrl}${LABEL_PATH}`,
          fail_list: unprintable.map((tracking_no) => refusal(13201, { tracking_no })),
        });
      }
      case 'batch_get_asf': {
        const charged = known.filter((order) => !CODES_BEFORE_CHARGING.has(lastCode(order)));
        const uncharged = asked.filter((trackingNo) => !charged.some((order) => order.tracking_no === trackingNo));
        return this.#reply(0, {
          orders: charged.map(({ tracking_no, parcel_weight }) => ({
            tracking_no,
            parcel_info: { chargeable_weight: parcel_weight },
            fee_info: { actual_shipping_fee: 9.5 },
          })),
          fail_list: uncharged.map((tracking_no) => refusal(13151, { tracking_no })),
        });
      }
      default:
        return new Response('not found', { status: 404 });
    }
  }

  #create(sent: SentOrder[]): Response {
    const going = (postcode: StandInPostcode) => sent.some((order) => isGoingTo(order, postcode));
    if (going(StandInPostcode.LOGIN_REFUSED)) return this.#reply(1007, null);
    const booked: Record<string, unknown>[] = [];
    const failures: Record<string, unknown>[] = [];
    for (const order of sent) {
      const { order_id, parcel_info } = order;
      if (isGoingTo(order, StandInPostcode.NOT_COVERED)) failures.push(refusal(10019, { order_id }));
      else if (this.#orders.some((stored) => stored.order_id === order_id)) failures.push(refusal(13103, { order_id }));
      else {
        const tracking_no = `SPXMY${String(this.#orders.length + 1).padStart(12, '0')}`;
        const { parcel_weight } = parcel_info;
        this.#orders.push({ order_id, tracking_no, parcel_weight, routes: [{ status_code: '1001', timestamp: this.#clock }] });
        booked.push({ order_id, tracking_no, estimated_shipping_fee: 9.5 });
      }
    }
    if (going(StandInPostcode.REPLY_LOST)) throw new TypeError('connection reset');
    return this.#reply(0, { orders: booked, fail_list: failures });
  }
}
