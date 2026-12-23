import { hmacHex, hmacMatches } from '../hmac';
import { isRecord, parsedJson, textOf, type JsonRecord } from '../json';
import { refusalFrom, systemFailure, type SpxRefusal } from './errors';
import { SPX_MOST_REQUESTS_AT_ONCE } from './limits';
import { RequestLimit } from './request-limit';

/** The SPX login. `appSecret` signs our requests and SPX's webhook messages. */
export interface SpxAccount {
  baseUrl: string;
  appId: string;
  appSecret: string;
  userId: number;
  userSecret: string;
}

/** SPX's answer. `leftOut` is what to say about a parcel that `data` does not mention. */
export interface SpxReply {
  data: unknown;
  leftOut: SpxRefusal;
}

const REPLY_TIMEOUT_MS = 30_000;
const LONGEST_KEPT_REPLY = 500;

const signedText = (appId: string, timestamp: string, randomNum: string, body: string) => `${appId}_${timestamp}_${randomNum}_${body}`;

const randomInt63 = () => String((crypto.getRandomValues(new BigUint64Array(1))[0] ?? 0n) >> 1n);

const noAnswer = (rawReply: unknown): SpxReply => ({
  data: null,
  leftOut: { failure: systemFailure('SPX did not answer in time or could not be reached.', rawReply), mayHaveHappened: true },
});

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The headers SPX wants on a request: our app id and a signature of the exact body. */
export async function signedHeaders(account: SpxAccount, body: string, timestamp: string, randomNum: string): Promise<Headers> {
  return new Headers({
    'content-type': 'application/json; charset=utf-8',
    'app-id': account.appId,
    timestamp,
    'random-num': randomNum,
    'check-sign': await hmacHex(signedText(account.appId, timestamp, randomNum, body), account.appSecret),
  });
}

/** Whether SPX signed this body for our app. */
export async function isSignedBySpx(account: SpxAccount, headers: Headers, body: string): Promise<boolean> {
  if (headers.get('app-id') !== account.appId) return false;
  const text = signedText(account.appId, headers.get('timestamp') ?? '', headers.get('random-num') ?? '', body);
  return hmacMatches((headers.get('check-sign') ?? '').toLowerCase(), text, account.appSecret);
}

/** Sends signed requests to SPX and says how each one ended. It never throws. At most six are open at once (D24). */
export class SpxClient {
  readonly #account: SpxAccount;
  readonly #fetch: typeof fetch;
  readonly #now: () => Date;
  readonly #limit = new RequestLimit(SPX_MOST_REQUESTS_AT_ONCE);

  constructor(options: { account: SpxAccount; fetch: typeof fetch; now: () => Date }) {
    const { account, fetch: send } = options;
    this.#account = account;
    this.#fetch = (input, init) => send(input, init);
    this.#now = options.now;
  }

  post(action: string, fields: JsonRecord): Promise<SpxReply> {
    return this.#limit.run(() => this.#send(action, fields));
  }

  download(link: string): Promise<{ bytes: Uint8Array } | { error: string }> {
    return this.#limit.run(() => this.#fetchFile(link));
  }

  async #send(action: string, fields: JsonRecord): Promise<SpxReply> {
    const body = JSON.stringify({ user_id: this.#account.userId, user_secret: this.#account.userSecret, ...fields });
    const timestamp = String(Math.floor(this.#now().getTime() / 1_000));
    const headers = await signedHeaders(this.#account, body, timestamp, randomInt63());
    try {
      const response = await this.#fetch(new URL(`/open/api/v1/order/${action}`, this.#account.baseUrl), {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(REPLY_TIMEOUT_MS),
      });
      const text = await response.text();
      const reply = parsedJson(text);
      if (!isRecord(reply) || textOf(reply['ret_code']) === null) {
        return noAnswer({ httpStatus: response.status, text: text.slice(0, LONGEST_KEPT_REPLY) });
      }
      if (textOf(reply['ret_code']) !== '0') return { data: reply['data'], leftOut: refusalFrom(reply) };
      return {
        data: reply['data'],
        leftOut: { failure: systemFailure("SPX's answer left this parcel out.", { message: reply['message'] }), mayHaveHappened: true },
      };
    } catch (error) {
      return noAnswer(errorText(error));
    }
  }

  async #fetchFile(link: string): Promise<{ bytes: Uint8Array } | { error: string }> {
    try {
      const response = await this.#fetch(new URL(link), { signal: AbortSignal.timeout(REPLY_TIMEOUT_MS) });
      if (!response.ok) return { error: `HTTP ${String(response.status)}` };
      return { bytes: new Uint8Array(await response.arrayBuffer()) };
    } catch (error) {
      return { error: errorText(error).replaceAll(link, 'the label link') };
    }
  }
}
