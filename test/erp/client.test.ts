import { describe, expect, it, vi } from 'vitest';
import spec from '../../contracts/erp-internal.openapi.json';
import { ErpFailure, erpClientFrom } from '../../src/erp/client';
import { CONTRACT_WAREHOUSES, TEST_SERVICE_TOKEN, fakeErp } from './fake-erp';

const CALLER = { companyId: 1, actingUser: '42' };

const ask = (answer: () => Response | Promise<Response>) => {
  const erp = fakeErp(answer);
  return { requests: erp.requests, result: erpClientFrom(erp.bindings, CALLER)?.warehouses() };
};

describe('the ERP client', () => {
  it('asks for warehouses as the contract says, with the key, the company and the user', async () => {
    const { requests, result } = ask(() => Response.json(CONTRACT_WAREHOUSES));
    expect(await result).toEqual({ ok: true, value: CONTRACT_WAREHOUSES.warehouses });
    const [request] = requests;
    expect(requests).toHaveLength(1);
    expect(request?.method).toBe('GET');
    expect(new URL(request?.url ?? '').pathname).toBe(`${spec.servers[0]?.url ?? ''}/warehouses`);
    expect(request?.headers.get('Authorization')).toBe(`Bearer ${TEST_SERVICE_TOKEN}`);
    expect(request?.headers.get('X-Company-Id')).toBe('1');
    expect(request?.headers.get('X-Acting-User')).toBe('42');
  });

  it.each<[string, ErpFailure, () => Response | Promise<Response>]>([
    ['a refused key', ErpFailure.REFUSED, () => Response.json({ error: 'bad_service_token', message: 'x' }, { status: 401 })],
    ['a refused request', ErpFailure.REFUSED, () => Response.json({ error: 'invalid_body', message: 'x' }, { status: 400 })],
    ['an ERP error', ErpFailure.NO_ANSWER, () => Response.json({ error: 'load_failed', message: 'x' }, { status: 500 })],
    ['a lost connection', ErpFailure.NO_ANSWER, () => Promise.reject(new Error('connection lost'))],
    ['an answer that is not JSON', ErpFailure.NO_ANSWER, () => new Response('<html>')],
    ['an answer without the list', ErpFailure.NO_ANSWER, () => Response.json({})],
    ['a list with one unreadable warehouse', ErpFailure.NO_ANSWER, () => Response.json({ warehouses: [...CONTRACT_WAREHOUSES.warehouses, { id: 'x' }] })],
  ])('on %s says the call was %s, and logs it without the key', async (_label, failure, answer) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await ask(answer).result).toEqual({ ok: false, failure });
      expect(log).toHaveBeenCalledOnce();
      expect(JSON.stringify(log.mock.calls)).not.toContain(TEST_SERVICE_TOKEN);
    } finally {
      log.mockRestore();
    }
  });

  it('is not there until both the binding and the key are set', () => {
    const { HOUZS_ERP, TMS_SERVICE_TOKEN } = fakeErp(() => Response.json({})).bindings;
    expect(erpClientFrom({ HOUZS_ERP, TMS_SERVICE_TOKEN: undefined }, CALLER)).toBeNull();
    expect(erpClientFrom({ HOUZS_ERP, TMS_SERVICE_TOKEN: '' }, CALLER)).toBeNull();
    expect(erpClientFrom({ HOUZS_ERP: undefined, TMS_SERVICE_TOKEN }, CALLER)).toBeNull();
  });
});
