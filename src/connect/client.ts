import { isRecord, parsedJson } from '../courier/json';

const REPLY_TIMEOUT_MS = 5_000;
const MAX_ERROR_LENGTH = 300;
const NOT_CONFIRMED = 'Connect did not say that WhatsApp took the message.';

/** Houzs Connect's address and the TMS's own key. While either is not set, no WhatsApp is sent (D18). */
export interface ConnectBindings {
  CONNECT_URL?: string;
  CONNECT_KEY?: string;
}

/** The messages Connect sends for the TMS, by the name of the flow in Connect. */
export enum ConnectFlow {
  PARCEL_PACKED = 'Courier Parcel Packed',
  TRACKING_LINK = 'Courier Tracking Link',
}

/** One WhatsApp. Connect never sends the same `requestId` twice. */
export interface ConnectMessage {
  requestId: string;
  flow: ConnectFlow;
  phone: string;
  name: string;
  attributes: Record<string, string>;
}

/** What became of a message. `isAnswered` is false when Connect gave no answer at all, so the next message would wait for nothing too. */
export type ConnectAnswer = { ok: true; messageId: string; text: string | null } | { ok: false; isAnswered: boolean; error: string };

function readAnswer(status: number, body: unknown): ConnectAnswer {
  const answer = isRecord(body) ? body : {};
  const send: unknown = Array.isArray(answer['sends']) ? answer['sends'][0] : null;
  const { ok, messageId, text, reason } = isRecord(send) ? send : {};
  if (status === 200 && ok === true && typeof messageId === 'string') return { ok: true, messageId, text: typeof text === 'string' ? text : null };
  const error = [reason, answer['error']].find((words) => typeof words === 'string') ?? NOT_CONFIRMED;
  return { ok: false, isAnswered: status < 500, error: `${String(status)}: ${error}`.slice(0, MAX_ERROR_LENGTH) };
}

/** Calls Houzs Connect as `docs/connect-contract.md` says. It never throws, and never logs a phone number. */
export class ConnectClient {
  readonly #url: URL;
  readonly #key: string;

  constructor(url: URL, key: string) {
    this.#url = url;
    this.#key = key;
  }

  async send({ requestId, flow, phone, name, attributes }: ConnectMessage): Promise<ConnectAnswer> {
    const answer = await this.#post({ requestId, automation: flow, phone, name, attributes });
    if (!answer.ok) console.error({ event: 'whatsapp-not-sent', flow, requestId, reason: answer.error });
    return answer;
  }

  async #post(body: object): Promise<ConnectAnswer> {
    try {
      const response = await fetch(new URL('/api/webhooks/erp', this.#url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-connect-key': this.#key },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(REPLY_TIMEOUT_MS),
      });
      return readAnswer(response.status, parsedJson(await response.text()));
    } catch (error) {
      return { ok: false, isAnswered: false, error: (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_LENGTH) };
    }
  }
}

/** The Connect client, or null while the address or the key is not set. That is the off switch (D18). */
export function connectClientFrom({ CONNECT_URL, CONNECT_KEY }: ConnectBindings): ConnectClient | null {
  if (CONNECT_URL === undefined || CONNECT_KEY === undefined || CONNECT_KEY === '') return null;
  const url = URL.parse(CONNECT_URL);
  if (url?.protocol === 'https:') return new ConnectClient(url, CONNECT_KEY);
  console.error({ event: 'connect-address-not-usable' });
  return null;
}
