import type { ParcelItem } from '../courier/courier';
import { isRecord, parsedJson, type JsonRecord } from '../courier/json';
import type { ErpCalls } from './calls';

/** The ERP Worker's internal entrypoint and the key for it (D12). Both stay unset until the ERP side is live. */
export interface ErpBindings {
  HOUZS_ERP: { fetch: typeof fetch } | undefined;
  TMS_SERVICE_TOKEN: string | undefined;
}

/** Who a call is for. `actingUser` is recorded by the ERP beside "done by TMS" (D12). */
export interface ErpCaller {
  companyId: number;
  actingUser: string;
}

/** Why a call to the ERP gave nothing. Trying again cannot fix `REFUSED`: the ERP answered 400 or 401, so the key or the request is wrong. `DECLINED` is a rule of the ERP, in words for staff. */
export enum ErpFailure {
  REFUSED = 'refused',
  DECLINED = 'declined',
  NO_ANSWER = 'no_answer',
}

/** The ERP's answer. A failure is logged here, so the caller only has to tell the user. */
export type ErpAnswer<T> = { ok: true; value: T } | { ok: false; failure: ErpFailure.REFUSED | ErpFailure.NO_ANSWER };

/** The ERP's answer to a change it may decline. */
export type ErpDecision<T> = ErpAnswer<T> | { ok: false; failure: ErpFailure.DECLINED; message: string };

export interface ErpWarehouse {
  id: string;
  code: string;
  name: string;
  isActive: boolean;
}

/** What a DO holds, and why it may not be sent now, in words for staff. `cannotShip` is null when it may. */
export interface ErpParcelContents {
  items: ParcelItem[];
  cannotShip: string | null;
}

/** What staff see of a DO's goods while they pack. */
export interface ErpPackingContents {
  items: ParcelItem[];
  soNumbers: string[];
}

/** One draft DO to make. `addressSoNumber` is the SO whose address staff picked after they checked that the SOs go to one place, or null when nobody had to (D15). */
export interface ErpNewDraft {
  warehouseId: string;
  addressSoNumber: string | null;
  lines: { soItemId: string; qty: number }[];
}

/** A draft DO the ERP made. `index` is its place in the request. */
export interface ErpDraft {
  index: number;
  doId: string;
  doNumber: string;
}

const ADDRESS_FIELDS = ['customerName', 'phone', 'address1', 'address2', 'city', 'state', 'postcode'] as const;

/** The delivery address on one SO, for staff to compare. */
export type ErpSoAddress = { soNumber: string } & Record<(typeof ADDRESS_FIELDS)[number], string | null>;

/** The parcel whose SOs have different addresses. `index` is its place in the request. */
export interface ErpAddressesDiffer {
  index: number;
  addresses: ErpSoAddress[];
}

/** The ERP's answer to new drafts. `addressesDiffer` is null when the ERP declined for another reason. */
export type ErpDraftsDecision = ErpAnswer<ErpDraft[]> | { ok: false; failure: ErpFailure.DECLINED; message: string; addressesDiffer: ErpAddressesDiffer | null };

/** Words for the ERP's bell. The same `dedupeKey` rings once. */
export interface ErpAlert {
  title: string;
  body: string;
  dedupeKey: string;
}

const BASE_URL = 'https://erp.internal/internal/tms';
const REPLY_TIMEOUT_MS = 10_000;
/** The parcel list opens without the ERP, so it waits less for it (owner, 2026-12-23). */
const LIST_REPLY_TIMEOUT_MS = 3_000;
const CHANGE_REPLY_TIMEOUT_MS = 20_000;
const DECLINED_STATUSES: ReadonlySet<number> = new Set([404, 409]);
const ADDRESSES_DIFFER = 'addresses_differ';
const STILL_RUNNING = 'idempotency_in_flight';
const REFUSED_STATUSES: ReadonlySet<number> = new Set([400, 401]);
const NOT_FOUND_IN_COMPANY = 'not_found_in_company';
/** The longest cancel reason the ERP takes. */
export const MAX_REASON_LENGTH = 500;
const MAX_ALERT_LENGTH = 2_000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Whether a text is an id as the ERP writes it. */
export const isUuid = (text: string): boolean => UUID.test(text);

/** The most DOs endpoint 1 takes in one call. */
export const DOS_PER_CALL = 100;

interface ErpRead<T> {
  path: string;
  pathForLog: string;
  timeoutMs: number;
  read: (body: unknown) => T | null;
  whenNotFound: T | null;
}

type ErpReply<T> = ErpAnswer<T> | { ok: false; failure: ErpFailure.DECLINED; message: string; refusal: JsonRecord };

interface ErpChange<T> {
  path: string;
  pathForLog: string;
  body: unknown;
  headers: Record<string, string>;
  read: (body: unknown) => T | null;
}

function isWarehouse(value: unknown): value is ErpWarehouse {
  return isRecord(value) && typeof value['id'] === 'string' && typeof value['code'] === 'string' && typeof value['name'] === 'string' && typeof value['isActive'] === 'boolean';
}

function warehousesIn(body: unknown): ErpWarehouse[] | null {
  const list = isRecord(body) ? body['warehouses'] : null;
  return Array.isArray(list) && list.every(isWarehouse) ? list : null;
}

function doIdIn(deliveryOrder: unknown): string | null {
  const id = isRecord(deliveryOrder) ? deliveryOrder['doId'] : null;
  return typeof id === 'string' && UUID.test(id) ? id.toLowerCase() : null;
}

function doIdsIn(body: unknown): string[] | null {
  const list = isRecord(body) ? body['deliveryOrders'] : null;
  if (!Array.isArray(list)) return null;
  const ids = list.map(doIdIn).filter((id) => id !== null);
  return ids.length === list.length ? ids : null;
}

const isSoNumbers = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === 'string');

function soNumbersIn(body: unknown): Map<string, string[]> | null {
  const list = isRecord(body) ? body['deliveryOrders'] : null;
  if (!Array.isArray(list)) return null;
  const byDo = new Map<string, string[]>();
  for (const entry of list) {
    const doId = doIdIn(entry);
    const soNumbers: unknown = isRecord(entry) ? entry['soNumbers'] : null;
    if (doId === null || !isSoNumbers(soNumbers)) return null;
    byDo.set(doId, soNumbers);
  }
  return byDo;
}

function itemIn(line: unknown): ParcelItem | null {
  if (!isRecord(line) || typeof line['itemCode'] !== 'string' || typeof line['qty'] !== 'number') return null;
  const description = typeof line['description'] === 'string' ? line['description'].trim() : '';
  return { name: description === '' ? line['itemCode'] : description, quantity: line['qty'] };
}

const NO_CALLS_LEFT = 'no_calls_left';
const UNREADABLE = Symbol('unreadable');

function refusalIn(value: unknown): string | null | typeof UNREADABLE {
  if (value === null) return null;
  return isRecord(value) && typeof value['message'] === 'string' ? value['message'] : UNREADABLE;
}

function contentsIn(body: unknown): Map<string, ErpParcelContents> | null {
  const list = isRecord(body) ? body['deliveryOrders'] : null;
  if (!Array.isArray(list)) return null;
  const byDo = new Map<string, ErpParcelContents>();
  for (const entry of list) {
    const doId = doIdIn(entry);
    const lines: unknown = isRecord(entry) ? entry['lines'] : null;
    const cannotShip = isRecord(entry) ? refusalIn(entry['cannotShip']) : UNREADABLE;
    const items = Array.isArray(lines) ? lines.map(itemIn).filter((item) => item !== null) : null;
    if (doId === null || cannotShip === UNREADABLE || items === null || items.length !== (lines as unknown[]).length) return null;
    byDo.set(doId, { items, cannotShip });
  }
  return byDo;
}

function packingContentsIn(body: unknown): Map<string, ErpPackingContents> | null {
  const contents = contentsIn(body);
  const soNumbers = soNumbersIn(body);
  if (contents === null || soNumbers === null) return null;
  return new Map([...contents].map(([doId, { items }]) => [doId, { items, soNumbers: soNumbers.get(doId) ?? [] }]));
}

function draftsIn(body: unknown): ErpDraft[] | null {
  const list = isRecord(body) ? body['parcels'] : null;
  if (!Array.isArray(list)) return null;
  const drafts = list.flatMap((entry): ErpDraft[] => {
    const doId = doIdIn(entry);
    if (doId === null || !isRecord(entry) || typeof entry['index'] !== 'number' || typeof entry['doNumber'] !== 'string') return [];
    return [{ index: entry['index'], doId, doNumber: entry['doNumber'] }];
  });
  return drafts.length === list.length ? drafts : null;
}

function soAddressIn(value: unknown): ErpSoAddress | null {
  if (!isRecord(value) || typeof value['soNumber'] !== 'string') return null;
  const textOf = (field: (typeof ADDRESS_FIELDS)[number]): string | null => (typeof value[field] === 'string' ? value[field] : null);
  return {
    soNumber: value['soNumber'],
    customerName: textOf('customerName'),
    phone: textOf('phone'),
    address1: textOf('address1'),
    address2: textOf('address2'),
    city: textOf('city'),
    state: textOf('state'),
    postcode: textOf('postcode'),
  };
}

function addressesDifferIn({ error, parcelIndex, addresses }: JsonRecord): ErpAddressesDiffer | null {
  if (error !== ADDRESSES_DIFFER || typeof parcelIndex !== 'number' || !Array.isArray(addresses)) return null;
  const read = addresses.map(soAddressIn).filter((address) => address !== null);
  return read.length === addresses.length ? { index: parcelIndex, addresses: read } : null;
}

function confirmationsIn(body: unknown): Map<string, string | null> | null {
  const list = isRecord(body) ? body['deliveryOrders'] : null;
  if (!Array.isArray(list)) return null;
  const byDo = new Map<string, string | null>();
  for (const entry of list) {
    const doId = doIdIn(entry);
    const refusal = isRecord(entry) ? refusalIn(entry['refusal']) : UNREADABLE;
    if (doId === null || refusal === UNREADABLE || !isRecord(entry) || entry['confirmed'] !== (refusal === null)) return null;
    byDo.set(doId, refusal);
  }
  return byDo;
}

const anyAnswer = (body: unknown): true | null => (isRecord(body) ? true : null);

function isHeardIn(body: unknown): boolean | null {
  if (!isRecord(body) || typeof body['sent'] !== 'boolean' || typeof body['alreadySent'] !== 'boolean') return null;
  return body['sent'] || body['alreadySent'];
}

/**
 * Calls the ERP's internal endpoints (D15). It never throws, and never logs the ids or numbers asked for.
 * `soNumbersOfDos` (endpoint 1, up to `DOS_PER_CALL` DOs) gives every SO of each DO, by DO id, and leaves out a DO that is not a postage DO of the company.
 * `parcelContents` is the same endpoint, read for a booking, and `packingContents` read for packing. `warehousesForPacking` is `warehouses` for a page that opens without the ERP, so it waits less. `createDrafts` (4) makes all or none. `confirmDos` (9) gives null for each confirmed DO, else why not.
 * `alertCreateFailed` rings IT, and `alertCourierProblem` the people who handle delivery problems, about one DO (8). `alertUnknownStatus` rings IT about a code nobody knows. They say whether somebody has it now. A bell that reached nobody is false.
 * `hasRoomFor` says whether this run of the Worker may still make that many calls. Past the limit no call is made, and the answer is `NO_ANSWER`.
 * `postageDoIdsOfSo` (endpoint 2) takes a whole SO number and gives no ids when the company has no such SO.
 */
export class ErpClient {
  readonly #erp: { fetch: typeof fetch };
  readonly #headers: Record<string, string>;
  readonly #calls: ErpCalls;

  constructor(options: { erp: { fetch: typeof fetch }; serviceToken: string; caller: ErpCaller; calls: ErpCalls }) {
    const { erp, serviceToken, caller, calls } = options;
    this.#erp = erp;
    this.#calls = calls;
    this.#headers = { Authorization: `Bearer ${serviceToken}`, 'X-Company-Id': String(caller.companyId), 'X-Acting-User': caller.actingUser };
  }

  hasRoomFor(calls: number): boolean {
    return this.#calls.hasRoomFor(calls);
  }

  warehouses(): Promise<ErpAnswer<ErpWarehouse[]>> {
    return this.#get({ path: '/warehouses', pathForLog: '/warehouses', timeoutMs: REPLY_TIMEOUT_MS, read: warehousesIn, whenNotFound: null });
  }

  warehousesForPacking(): Promise<ErpAnswer<ErpWarehouse[]>> {
    return this.#get({ path: '/warehouses', pathForLog: '/warehouses', timeoutMs: LIST_REPLY_TIMEOUT_MS, read: warehousesIn, whenNotFound: null });
  }

  packingContents(doIds: string[]): Promise<ErpAnswer<Map<string, ErpPackingContents>>> {
    const path = '/delivery-orders/lines';
    return this.#get({ path: `${path}?ids=${doIds.join(',')}`, pathForLog: path, timeoutMs: LIST_REPLY_TIMEOUT_MS, read: packingContentsIn, whenNotFound: null });
  }

  soNumbersOfDos(doIds: string[]): Promise<ErpAnswer<Map<string, string[]>>> {
    const path = '/delivery-orders/lines';
    return this.#get({ path: `${path}?ids=${doIds.join(',')}`, pathForLog: path, timeoutMs: LIST_REPLY_TIMEOUT_MS, read: soNumbersIn, whenNotFound: null });
  }

  postageDoIdsOfSo(soNumber: string): Promise<ErpAnswer<string[]>> {
    const pathFor = (number: string) => `/sales-orders/${number}/postage-delivery-orders`;
    return this.#get({ path: pathFor(encodeURIComponent(soNumber)), pathForLog: pathFor('{soNumber}'), timeoutMs: LIST_REPLY_TIMEOUT_MS, read: doIdsIn, whenNotFound: [] });
  }

  parcelContents(doIds: string[]): Promise<ErpAnswer<Map<string, ErpParcelContents>>> {
    const path = '/delivery-orders/lines';
    return this.#get({ path: `${path}?ids=${doIds.join(',')}`, pathForLog: path, timeoutMs: REPLY_TIMEOUT_MS, read: contentsIn, whenNotFound: null });
  }

  async createDrafts(drafts: ErpNewDraft[], idempotencyKey: string): Promise<ErpDraftsDecision> {
    const path = '/delivery-orders/postage-drafts';
    const parcels = drafts.map(({ warehouseId, lines, addressSoNumber }) => ({ warehouseId, lines, ...(addressSoNumber === null ? {} : { addressSoNumber }) }));
    const reply = await this.#send({ path, pathForLog: path, body: { parcels }, headers: { 'Idempotency-Key': idempotencyKey }, read: draftsIn });
    if (reply.ok || reply.failure !== ErpFailure.DECLINED) return reply;
    return { ok: false, failure: reply.failure, message: reply.message, addressesDiffer: addressesDifferIn(reply.refusal) };
  }

  confirmDos(doIds: string[]): Promise<ErpDecision<Map<string, string | null>>> {
    const path = '/delivery-orders/postage-confirmed';
    return this.#post({ path, pathForLog: path, body: { doIds }, headers: {}, read: confirmationsIn });
  }

  cancelDo(doId: string, reason: string): Promise<ErpDecision<true>> {
    const body = { reason: reason.slice(0, MAX_REASON_LENGTH) };
    return this.#post({ path: `/delivery-orders/${doId}/cancel`, pathForLog: '/delivery-orders/{doId}/cancel', body, headers: {}, read: anyAnswer });
  }

  markPickedUp(doId: string, pickedUpAt: Date): Promise<ErpDecision<true>> {
    return this.#post({ path: `/delivery-orders/${doId}/picked-up`, pathForLog: '/delivery-orders/{doId}/picked-up', body: { pickedUpAt }, headers: {}, read: anyAnswer });
  }

  markDelivered(doId: string, deliveredAt: Date): Promise<ErpDecision<true>> {
    return this.#post({ path: `/delivery-orders/${doId}/delivered`, pathForLog: '/delivery-orders/{doId}/delivered', body: { deliveredAt }, headers: {}, read: anyAnswer });
  }

  alertCreateFailed(alert: ErpAlert): Promise<boolean> {
    return this.#alert({ kind: 'CREATE_FAILED' }, alert);
  }

  alertCourierProblem(doId: string, alert: ErpAlert): Promise<boolean> {
    return this.#alert({ kind: 'COURIER_PROBLEM', doId }, alert);
  }

  alertUnknownStatus(doId: string, alert: ErpAlert): Promise<boolean> {
    return this.#alert({ kind: 'UNKNOWN_STATUS_CODE', doId }, alert);
  }

  async #alert(about: { kind: string; doId?: string }, alert: ErpAlert): Promise<boolean> {
    const body = { ...about, ...alert, body: alert.body.slice(0, MAX_ALERT_LENGTH) };
    const answer = await this.#post({ path: '/alerts', pathForLog: '/alerts', body, headers: {}, read: isHeardIn });
    if (answer.ok && !answer.value) console.error({ event: 'erp-bell-reached-nobody', kind: about.kind });
    return answer.ok && answer.value;
  }

  #mayCall(pathForLog: string): boolean {
    if (this.#calls.takeOne()) return true;
    console.error({ event: 'erp-call-failed', path: pathForLog, status: null, reason: NO_CALLS_LEFT });
    return false;
  }

  async #post<T>(change: ErpChange<T>): Promise<ErpDecision<T>> {
    const reply = await this.#send(change);
    return reply.ok || reply.failure !== ErpFailure.DECLINED ? reply : { ok: false, failure: reply.failure, message: reply.message };
  }

  async #send<T>({ path, pathForLog, body, headers, read }: ErpChange<T>): Promise<ErpReply<T>> {
    if (!this.#mayCall(pathForLog)) return { ok: false, failure: ErpFailure.NO_ANSWER };
    try {
      const response = await this.#erp.fetch(`${BASE_URL}${path}`, {
        method: 'POST',
        headers: { ...this.#headers, ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CHANGE_REPLY_TIMEOUT_MS),
      });
      const answer = parsedJson(await response.text());
      const value = response.ok ? read(answer) : null;
      if (value !== null) return { ok: true, value };
      const reason = isRecord(answer) && typeof answer['error'] === 'string' ? answer['error'] : 'unreadable_answer';
      const message = isRecord(answer) && typeof answer['message'] === 'string' ? answer['message'] : null;
      console.error({ event: 'erp-call-failed', path: pathForLog, status: response.status, reason });
      if (DECLINED_STATUSES.has(response.status) && isRecord(answer) && message !== null && reason !== STILL_RUNNING) return { ok: false, failure: ErpFailure.DECLINED, message, refusal: answer };
      return { ok: false, failure: REFUSED_STATUSES.has(response.status) ? ErpFailure.REFUSED : ErpFailure.NO_ANSWER };
    } catch (error) {
      console.error({ event: 'erp-call-failed', path: pathForLog, status: null, reason: error instanceof Error ? error.message : String(error) });
      return { ok: false, failure: ErpFailure.NO_ANSWER };
    }
  }

  async #get<T>({ path, pathForLog, timeoutMs, read, whenNotFound }: ErpRead<T>): Promise<ErpAnswer<T>> {
    if (!this.#mayCall(pathForLog)) return { ok: false, failure: ErpFailure.NO_ANSWER };
    try {
      const response = await this.#erp.fetch(`${BASE_URL}${path}`, { headers: this.#headers, signal: AbortSignal.timeout(timeoutMs) });
      const body = parsedJson(await response.text());
      const value = response.ok ? read(body) : null;
      if (value !== null) return { ok: true, value };
      const reason = isRecord(body) && typeof body['error'] === 'string' ? body['error'] : 'unreadable_answer';
      if (response.status === 404 && reason === NOT_FOUND_IN_COMPANY && whenNotFound !== null) return { ok: true, value: whenNotFound };
      console.error({ event: 'erp-call-failed', path: pathForLog, status: response.status, reason });
      return { ok: false, failure: REFUSED_STATUSES.has(response.status) ? ErpFailure.REFUSED : ErpFailure.NO_ANSWER };
    } catch (error) {
      console.error({ event: 'erp-call-failed', path: pathForLog, status: null, reason: error instanceof Error ? error.message : String(error) });
      return { ok: false, failure: ErpFailure.NO_ANSWER };
    }
  }
}

/** The ERP client for one caller, or null while the binding or the key is not set. */
export function erpClientFrom({ HOUZS_ERP, TMS_SERVICE_TOKEN }: ErpBindings, caller: ErpCaller, calls: ErpCalls): ErpClient | null {
  if (HOUZS_ERP === undefined || TMS_SERVICE_TOKEN === undefined || TMS_SERVICE_TOKEN === '') return null;
  return new ErpClient({ erp: HOUZS_ERP, serviceToken: TMS_SERVICE_TOKEN, caller, calls });
}
