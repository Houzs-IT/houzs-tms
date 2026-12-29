import { describe, expect, it, vi } from 'vitest';
import spec from '../../contracts/erp-internal.openapi.json';
import { ErpCalls } from '../../src/erp/calls';
import { ErpFailure, erpClientFrom } from '../../src/erp/client';
import { CONTRACT_ADDRESSES_DIFFER, CONTRACT_CONFIRMED, CONTRACT_DO_LINES, CONTRACT_DRAFTS, CONTRACT_SO_DOS, CONTRACT_WAREHOUSES, TEST_SERVICE_TOKEN, fakeErp } from './fake-erp';

const CALLER = { companyId: 1, actingUser: '42' };

const ask = (answer: () => Response | Promise<Response>) => {
  const erp = fakeErp(answer);
  return { requests: erp.requests, result: erpClientFrom(erp.bindings, CALLER, new ErpCalls())?.warehouses() };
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

  it('reads every SO of each DO from the contract answer, and nothing else', async () => {
    const { bindings, requests } = fakeErp(() => Response.json(CONTRACT_DO_LINES));
    const [example] = CONTRACT_DO_LINES.deliveryOrders;
    const ids = [example?.doId ?? '', '6f1c2a3e-0000-4000-8000-000000000002'];
    const answer = await erpClientFrom(bindings, CALLER, new ErpCalls())?.soNumbersOfDos(ids);
    expect(answer).toEqual({ ok: true, value: new Map([[example?.doId, ['SO-2612-0107', 'SO-2612-0111']]]) });
    const url = new URL(requests[0]?.url ?? '');
    expect(url.pathname).toBe(`${spec.servers[0]?.url ?? ''}/delivery-orders/lines`);
    expect(url.searchParams.get('ids')).toBe(ids.join(','));
  });

  it("reads the ids of an SO's postage DOs from the contract answer", async () => {
    const { bindings, requests } = fakeErp(() => Response.json(CONTRACT_SO_DOS));
    const answer = await erpClientFrom(bindings, CALLER, new ErpCalls())?.postageDoIdsOfSo('SO-2612-0107');
    expect(answer).toEqual({ ok: true, value: CONTRACT_SO_DOS.deliveryOrders.map(({ doId }) => doId) });
    expect(new URL(requests[0]?.url ?? '').pathname).toBe(`${spec.servers[0]?.url ?? ''}/sales-orders/SO-2612-0107/postage-delivery-orders`);
  });

  it('takes an SO the company does not have as no DOs, but not a 404 for another reason', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const askFor = (response: Response) => erpClientFrom(fakeErp(() => response).bindings, CALLER, new ErpCalls())?.postageDoIdsOfSo('SO-2612-9999');
    try {
      expect(await askFor(Response.json({ error: 'not_found_in_company', message: 'x' }, { status: 404 }))).toEqual({ ok: true, value: [] });
      expect(log).not.toHaveBeenCalled();
      expect(await askFor(new Response('404 Not Found', { status: 404 }))).toEqual({ ok: false, failure: ErpFailure.NO_ANSWER });
      expect(log).toHaveBeenCalledOnce();
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    ['a DO id that is not a UUID', { deliveryOrders: [{ doId: "x' OR 1=1", soNumbers: ['SO-1'] }] }],
    ['a DO without its SOs', { deliveryOrders: [{ doId: '6f1c2a3e-0000-4000-8000-000000000001' }] }],
    ['a DO with no SO', { deliveryOrders: [{ doId: '6f1c2a3e-0000-4000-8000-000000000001', soNumbers: [] }] }],
    ['no list', {}],
  ])('does not use an answer with %s', async (_label, body) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { bindings } = fakeErp(() => Response.json(body));
      expect(await erpClientFrom(bindings, CALLER, new ErpCalls())?.soNumbersOfDos(['a'])).toEqual({ ok: false, failure: ErpFailure.NO_ANSWER });
    } finally {
      log.mockRestore();
    }
  });

  it('gives up on a list call after 3 seconds without trying again, and logs no id, number or key', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const silent = fakeErp(
      (request) =>
        new Promise((_resolve, reject) => {
          request.signal.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
          });
        }),
    );
    try {
      const started = Date.now();
      const erp = erpClientFrom(silent.bindings, CALLER, new ErpCalls());
      const answers = await Promise.all([erp?.soNumbersOfDos(['6f1c2a3e-0000-4000-8000-000000000001']), erp?.postageDoIdsOfSo('HC-SO-2612-086')]);
      const waited = Date.now() - started;
      expect(answers).toEqual([
        { ok: false, failure: ErpFailure.NO_ANSWER },
        { ok: false, failure: ErpFailure.NO_ANSWER },
      ]);
      expect(waited).toBeGreaterThan(2_500);
      expect(waited).toBeLessThan(4_500);
      expect(silent.requests).toHaveLength(2);
      expect(log).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(log.mock.calls)).not.toMatch(new RegExp(`6f1c2a3e|SO-2612|${TEST_SERVICE_TOKEN}`));
    } finally {
      log.mockRestore();
    }
  });

  it('is not there until both the binding and the key are set', () => {
    const { HOUZS_ERP, TMS_SERVICE_TOKEN } = fakeErp(() => Response.json({})).bindings;
    expect(erpClientFrom({ HOUZS_ERP, TMS_SERVICE_TOKEN: undefined }, CALLER, new ErpCalls())).toBeNull();
    expect(erpClientFrom({ HOUZS_ERP, TMS_SERVICE_TOKEN: '' }, CALLER, new ErpCalls())).toBeNull();
    expect(erpClientFrom({ HOUZS_ERP: undefined, TMS_SERVICE_TOKEN }, CALLER, new ErpCalls())).toBeNull();
  });
});

describe('the ERP client for a booking', () => {
  const DO_ID = '6f1c2a3e-0000-4000-8000-000000000001';
  const clientOf = (answer: () => Response | Promise<Response>) => {
    const { bindings, requests } = fakeErp(answer);
    const client = erpClientFrom(bindings, CALLER, new ErpCalls());
    if (client === null) throw new Error('no client');
    return { client, requests };
  };
  const quietly = async <T>(work: () => Promise<T>): Promise<T> => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      return await work();
    } finally {
      log.mockRestore();
    }
  };

  it('calls the ERP at most 30 times in one run, whoever the caller is', async () => {
    const erp = fakeErp(() => Response.json(CONTRACT_WAREHOUSES));
    const calls = new ErpCalls();
    const clients = [CALLER, { companyId: 2, actingUser: '7' }].map((caller) => erpClientFrom(erp.bindings, caller, calls));
    for (let n = 0; n < 30; n += 1) expect(await clients[n % 2]?.warehouses()).toMatchObject({ ok: true });
    expect([clients[0]?.hasRoomFor(1), await quietly(async () => clients[1]?.warehouses())]).toEqual([false, { ok: false, failure: ErpFailure.NO_ANSWER }]);
    expect(erp.requests).toHaveLength(30);
  });

  it('reads the items of a parcel and whether it can ship', async () => {
    const answer = await clientOf(() => Response.json(CONTRACT_DO_LINES)).client.parcelContents([DO_ID]);
    const [example] = CONTRACT_DO_LINES.deliveryOrders;
    const items = example?.lines.map(({ description, qty }) => ({ name: description, quantity: qty }));
    expect(answer).toEqual({ ok: true, value: new Map([[example?.doId, { items, cannotShip: null }]]) });
  });

  it('never takes a DO for one that can ship when the ERP does not say', async () => {
    const [example] = CONTRACT_DO_LINES.deliveryOrders;
    const { client } = clientOf(() => Response.json({ deliveryOrders: [{ ...example, cannotShip: undefined }] }));
    expect(await quietly(() => client.parcelContents([DO_ID]))).toEqual({ ok: false, failure: ErpFailure.NO_ANSWER });
  });

  it('makes drafts with the key, and reads them', async () => {
    const { client, requests } = clientOf(() => Response.json(CONTRACT_DRAFTS, { status: 201 }));
    expect(await client.createDrafts([], 'the-key')).toEqual({ ok: true, value: CONTRACT_DRAFTS.parcels });
    expect(requests[0]?.headers.get('Idempotency-Key')).toBe('the-key');
  });

  it('names the SO whose address staff picked, and only then', async () => {
    const { client, requests } = clientOf(() => Response.json(CONTRACT_DRAFTS, { status: 201 }));
    const parcel = { warehouseId: DO_ID, lines: [{ soItemId: DO_ID, qty: 1 }] };
    await client.createDrafts(
      [
        { ...parcel, addressSoNumber: 'SO-2612-0108' },
        { ...parcel, addressSoNumber: null },
      ],
      'the-key',
    );
    expect(await requests[0]?.json()).toEqual({ parcels: [{ ...parcel, addressSoNumber: 'SO-2612-0108' }, parcel] });
  });

  it('reads the addresses staff must compare, and logs none of them', async () => {
    const logged = vi.spyOn(console, 'error').mockReturnValue();
    const { message, parcelIndex: index, addresses } = CONTRACT_ADDRESSES_DIFFER;
    const answer = await clientOf(() => Response.json(CONTRACT_ADDRESSES_DIFFER, { status: 409 })).client.createDrafts([], 'the-key');
    expect(answer).toEqual({ ok: false, failure: ErpFailure.DECLINED, message, addressesDiffer: { index, addresses } });
    expect(JSON.stringify(logged.mock.calls)).not.toContain('Contoh');
    logged.mockRestore();
  });

  it.each<[string, object]>([
    ['no list', { addresses: undefined }],
    ['no parcel', { parcelIndex: undefined }],
    ['an address without its SO', { addresses: [{ ...CONTRACT_ADDRESSES_DIFFER.addresses[0], soNumber: null }] }],
  ])('still gives the words of the ERP when the addresses come with %s', async (_label, changes) => {
    const { client } = clientOf(() => Response.json({ ...CONTRACT_ADDRESSES_DIFFER, ...changes }, { status: 409 }));
    expect(await quietly(() => client.createDrafts([], 'the-key'))).toEqual({ ok: false, failure: ErpFailure.DECLINED, message: CONTRACT_ADDRESSES_DIFFER.message, addressesDiffer: null });
  });

  it('reads which DOs are confirmed and why the others are not', async () => {
    const answer = await clientOf(() => Response.json(CONTRACT_CONFIRMED)).client.confirmDos([DO_ID]);
    expect(answer).toEqual({ ok: true, value: new Map(CONTRACT_CONFIRMED.deliveryOrders.map(({ doId, refusal }) => [doId, refusal?.message ?? null])) });
  });

  it.each<[string, number, string, object]>([
    ['a rule of the ERP', 409, 'not_ready', { ok: false, failure: ErpFailure.DECLINED, message: 'words', addressesDiffer: null }],
    ['something not in the company', 404, 'not_found_in_company', { ok: false, failure: ErpFailure.DECLINED, message: 'words', addressesDiffer: null }],
    ['the same request still running', 409, 'idempotency_in_flight', { ok: false, failure: ErpFailure.NO_ANSWER }],
    ['a refused key', 401, 'bad_service_token', { ok: false, failure: ErpFailure.REFUSED }],
    ['an ERP error', 503, 'stock_busy', { ok: false, failure: ErpFailure.NO_ANSWER }],
  ])('tells %s apart', async (_label, status, error, expected) => {
    const { client } = clientOf(() => Response.json({ error, message: 'words' }, { status }));
    expect(await quietly(() => client.createDrafts([], 'the-key'))).toEqual(expected);
  });

  it('rings the people who handle delivery problems about one DO, in words the ERP takes', async () => {
    const { client, requests } = clientOf(() => Response.json({}));
    await client.alertCourierProblem(DO_ID, { title: 't', body: 'x'.repeat(2_001), dedupeKey: 'k' });
    expect(await requests[0]?.json()).toEqual({ kind: 'COURIER_PROBLEM', doId: DO_ID, title: 't', body: 'x'.repeat(spec.components.schemas.AlertRequest.properties.body.maxLength), dedupeKey: 'k' });
  });

  it.each([
    [{ sent: true, alreadySent: false }, true],
    [{ sent: false, alreadySent: true }, true],
    [{ sent: false, alreadySent: false }, false],
    [{}, false],
  ])('counts the bell as heard only when somebody has it: %j', async (answer, isHeard) => {
    const alert = { title: 't', body: 'b', dedupeKey: 'k' };
    const { client } = clientOf(() => Response.json(answer));
    expect([await client.alertCreateFailed(alert), await client.alertCourierProblem(DO_ID, alert)]).toEqual([isHeard, isHeard]);
  });

  it('cancels a DO with a reason, and rings IT', async () => {
    const { client, requests } = clientOf(() => Response.json({}));
    await client.cancelDo(DO_ID, 'gone');
    await client.alertCreateFailed({ title: 't', body: 'b', dedupeKey: 'k' });
    expect(await Promise.all(requests.map((request) => request.json()))).toEqual([{ reason: 'gone' }, { kind: 'CREATE_FAILED', title: 't', body: 'b', dedupeKey: 'k' }]);
    expect(new URL(requests[0]?.url ?? '').pathname).toBe(`${spec.servers[0]?.url ?? ''}/delivery-orders/${DO_ID}/cancel`);
  });
});
