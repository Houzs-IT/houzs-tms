import { isRecord, parsedJson } from '../courier/json';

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

/** Why a call to the ERP gave nothing. Trying again cannot fix `REFUSED`: the ERP answered 400 or 401, so the key or the request is wrong. */
export enum ErpFailure {
  REFUSED = 'refused',
  NO_ANSWER = 'no_answer',
}

/** The ERP's answer. A failure is logged here, so the caller only has to tell the user. */
export type ErpAnswer<T> = { ok: true; value: T } | { ok: false; failure: ErpFailure };

export interface ErpWarehouse {
  id: string;
  code: string;
  name: string;
  isActive: boolean;
}

const BASE_URL = 'https://erp.internal/internal/tms';
const REPLY_TIMEOUT_MS = 10_000;
/** The parcel list opens without the ERP, so it waits less for it (owner, 2026-12-23). */
const LIST_REPLY_TIMEOUT_MS = 3_000;
const REFUSED_STATUSES: ReadonlySet<number> = new Set([400, 401]);
const NOT_FOUND_IN_COMPANY = 'not_found_in_company';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The most DOs endpoint 1 takes in one call. */
export const DOS_PER_CALL = 100;

interface ErpRead<T> {
  path: string;
  pathForLog: string;
  timeoutMs: number;
  read: (body: unknown) => T | null;
  whenNotFound: T | null;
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

/**
 * Calls the ERP's internal endpoints (D15). It never throws, and never logs the ids or numbers asked for.
 * `soNumbersOfDos` (endpoint 1, up to `DOS_PER_CALL` DOs) gives every SO of each DO, by DO id, and leaves out a DO that is not a postage DO of the company.
 * `postageDoIdsOfSo` (endpoint 2) takes a whole SO number and gives no ids when the company has no such SO.
 */
export class ErpClient {
  readonly #erp: { fetch: typeof fetch };
  readonly #headers: Record<string, string>;

  constructor(options: { erp: { fetch: typeof fetch }; serviceToken: string; caller: ErpCaller }) {
    const { erp, serviceToken, caller } = options;
    this.#erp = erp;
    this.#headers = { Authorization: `Bearer ${serviceToken}`, 'X-Company-Id': String(caller.companyId), 'X-Acting-User': caller.actingUser };
  }

  warehouses(): Promise<ErpAnswer<ErpWarehouse[]>> {
    return this.#get({ path: '/warehouses', pathForLog: '/warehouses', timeoutMs: REPLY_TIMEOUT_MS, read: warehousesIn, whenNotFound: null });
  }

  soNumbersOfDos(doIds: string[]): Promise<ErpAnswer<Map<string, string[]>>> {
    const path = '/delivery-orders/lines';
    return this.#get({ path: `${path}?ids=${doIds.join(',')}`, pathForLog: path, timeoutMs: LIST_REPLY_TIMEOUT_MS, read: soNumbersIn, whenNotFound: null });
  }

  postageDoIdsOfSo(soNumber: string): Promise<ErpAnswer<string[]>> {
    const pathFor = (number: string) => `/sales-orders/${number}/postage-delivery-orders`;
    return this.#get({ path: pathFor(encodeURIComponent(soNumber)), pathForLog: pathFor('{soNumber}'), timeoutMs: LIST_REPLY_TIMEOUT_MS, read: doIdsIn, whenNotFound: [] });
  }

  async #get<T>({ path, pathForLog, timeoutMs, read, whenNotFound }: ErpRead<T>): Promise<ErpAnswer<T>> {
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
export function erpClientFrom({ HOUZS_ERP, TMS_SERVICE_TOKEN }: ErpBindings, caller: ErpCaller): ErpClient | null {
  if (HOUZS_ERP === undefined || TMS_SERVICE_TOKEN === undefined || TMS_SERVICE_TOKEN === '') return null;
  return new ErpClient({ erp: HOUZS_ERP, serviceToken: TMS_SERVICE_TOKEN, caller });
}
