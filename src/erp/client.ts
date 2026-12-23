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
const REFUSED_STATUSES: ReadonlySet<number> = new Set([400, 401]);

function isWarehouse(value: unknown): value is ErpWarehouse {
  return isRecord(value) && typeof value['id'] === 'string' && typeof value['code'] === 'string' && typeof value['name'] === 'string' && typeof value['isActive'] === 'boolean';
}

function warehousesIn(body: unknown): ErpWarehouse[] | null {
  const list = isRecord(body) ? body['warehouses'] : null;
  return Array.isArray(list) && list.every(isWarehouse) ? list : null;
}

/** Calls the ERP's internal endpoints (D15). It never throws. */
export class ErpClient {
  readonly #erp: { fetch: typeof fetch };
  readonly #headers: Record<string, string>;

  constructor(options: { erp: { fetch: typeof fetch }; serviceToken: string; caller: ErpCaller }) {
    const { erp, serviceToken, caller } = options;
    this.#erp = erp;
    this.#headers = { Authorization: `Bearer ${serviceToken}`, 'X-Company-Id': String(caller.companyId), 'X-Acting-User': caller.actingUser };
  }

  warehouses(): Promise<ErpAnswer<ErpWarehouse[]>> {
    return this.#get('/warehouses', warehousesIn);
  }

  async #get<T>(path: string, read: (body: unknown) => T | null): Promise<ErpAnswer<T>> {
    try {
      const response = await this.#erp.fetch(`${BASE_URL}${path}`, { headers: this.#headers, signal: AbortSignal.timeout(REPLY_TIMEOUT_MS) });
      const body = parsedJson(await response.text());
      const value = response.ok ? read(body) : null;
      if (value !== null) return { ok: true, value };
      const reason = isRecord(body) && typeof body['error'] === 'string' ? body['error'] : 'unreadable_answer';
      console.error({ event: 'erp-call-failed', path, status: response.status, reason });
      return { ok: false, failure: REFUSED_STATUSES.has(response.status) ? ErpFailure.REFUSED : ErpFailure.NO_ANSWER };
    } catch (error) {
      console.error({ event: 'erp-call-failed', path, status: null, reason: error instanceof Error ? error.message : String(error) });
      return { ok: false, failure: ErpFailure.NO_ANSWER };
    }
  }
}

/** The ERP client for one caller, or null while the binding or the key is not set. */
export function erpClientFrom({ HOUZS_ERP, TMS_SERVICE_TOKEN }: ErpBindings, caller: ErpCaller): ErpClient | null {
  if (HOUZS_ERP === undefined || TMS_SERVICE_TOKEN === undefined || TMS_SERVICE_TOKEN === '') return null;
  return new ErpClient({ erp: HOUZS_ERP, serviceToken: TMS_SERVICE_TOKEN, caller });
}
