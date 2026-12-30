import { env, exports } from 'cloudflare:workers';
import postgres from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import spec from '../contracts/tms.openapi.json';
import { FakeStatusCode } from '../src/courier/fake/statuses';
import { SpxStatusCode } from '../src/courier/spx/statuses';
import { app } from '../src/index';
import { COMPANY_2990, HOUZS, LOGIN_TOKEN, operationsClaims, signedPass } from '../test/auth/passes';
import { TEST_SERVICE_TOKEN, fakeErp } from '../test/erp/fake-erp';

const { TEST_OWNER_DATABASE } = env as unknown as { TEST_OWNER_DATABASE: string };
const owner = postgres(TEST_OWNER_DATABASE, { max: 1, prepare: false, fetch_types: false });

interface Parcel {
  doNumber: string;
  parcelNo: number | null;
  parcelCount: number;
  [field: string]: unknown;
}

interface ParcelList {
  salesOrders: { soNumber: string | null; parcels: Parcel[] }[];
  page: number;
  pageSize: number;
  totalSalesOrders: number;
  soNumbersComplete: boolean;
}

const farFuture = { exp: 4_000_000_000_000, iat: Date.now() - 1_000 };

async function get(query: string, companyId: number): Promise<Response> {
  const pass = await signedPass(operationsClaims({ companies: [HOUZS, COMPANY_2990] }), farFuture);
  return exports.default.fetch(`https://tms.test/api/tms/parcels${query}`, {
    headers: { Authorization: `Bearer ${LOGIN_TOKEN}`, 'X-Session-Pass': pass, 'X-Company-Id': String(companyId) },
  });
}

async function list(query: string): Promise<ParcelList> {
  const response = await get(query, HOUZS.id);
  expect(response.status).toBe(200);
  return response.json();
}

const doNumbers = ({ salesOrders }: ParcelList) => salesOrders.map(({ parcels }) => parcels.map(({ doNumber }) => doNumber));

async function add(columns: Record<string, string | number>): Promise<void> {
  await owner`INSERT INTO scm.delivery_orders ${owner({ company_id: HOUZS.id, debtor_name: 'Test Customer', status: 'DRAFT', delivery_type: 'POSTAGE', ...columns })}`;
}

beforeEach(async () => {
  await owner`TRUNCATE scm.delivery_orders`;
});

describe('GET /api/tms/parcels', () => {
  it('gives a booked parcel with everything the list shows, and no phone or street', async () => {
    await add({
      do_number: 'HC-DO-2612-001',
      so_doc_no: 'HC-SO-2612-001',
      phone: '0123456789',
      address1: '2 Jalan Contoh',
      state: 'Selangor',
      postcode: '40000',
      courier_code: 'SPX',
      courier_tracking_no: 'SPXMY1',
      courier_status: 'PROBLEM',
      courier_status_code: '5001',
      courier_status_at: '2026-12-22T03:00:00Z',
      courier_booked_at: '2026-12-21T03:00:00Z',
      courier_pickup_slot_start: '2026-12-22T02:00:00Z',
      courier_pickup_slot_end: '2026-12-22T11:00:00Z',
      courier_weight_g: 1500,
      courier_billed_weight_g: 2000,
      courier_fee_estimate_sen: 950,
      courier_fee_actual_sen: 1100,
    });
    const response = await get('', HOUZS.id);
    const text = await response.clone().text();
    expect(text).not.toMatch(/0123456789|Jalan Contoh/);
    expect(await response.json()).toEqual({
      page: 1,
      pageSize: 50,
      totalSalesOrders: 1,
      soNumbersComplete: false,
      salesOrders: [
        {
          soNumber: 'HC-SO-2612-001',
          parcels: [
            {
              doId: expect.any(String) as unknown,
              doNumber: 'HC-DO-2612-001',
              doStatus: 'DRAFT',
              soNumbers: ['HC-SO-2612-001'],
              parcelNo: 1,
              parcelCount: 1,
              customerName: 'Test Customer',
              state: 'Selangor',
              postcode: '40000',
              courier: 'SPX',
              trackingNo: 'SPXMY1',
              status: 'PROBLEM',
              statusLabel: 'Pickup Failed',
              statusAt: '2026-12-22T03:00:00.000Z',
              needsAttention: true,
              canMarkPickedUp: false,
              bookedAt: '2026-12-21T03:00:00.000Z',
              pickupSlot: { start: '2026-12-22T02:00:00.000Z', end: '2026-12-22T11:00:00.000Z' },
              weightG: 1500,
              billedWeightG: 2000,
              feeEstimateSen: 950,
              feeActualSen: 1100,
              isFeeHigh: false,
              lastError: null,
            },
          ],
        },
      ],
    });
  });

  it('shows a draft whose courier order failed, with the reason', async () => {
    await add({ do_number: 'DO-1', so_doc_no: 'SO-1', courier_last_error_kind: 'DATA', courier_last_error_msg: 'Check the postcode.' });
    const [parcel] = (await list('')).salesOrders[0]?.parcels ?? [];
    expect(parcel).toMatchObject({ status: null, statusLabel: null, needsAttention: true, lastError: { kind: 'DATA', message: 'Check the postcode.' } });
  });

  it('never shows a lorry DO or another company', async () => {
    await add({ do_number: 'DO-1', so_doc_no: 'SO-1' });
    await add({ do_number: 'DO-2', so_doc_no: 'SO-2', delivery_type: 'LORRY' });
    await add({ do_number: 'DO-3', so_doc_no: 'SO-3', company_id: COMPANY_2990.id });
    expect(doNumbers(await list(''))).toEqual([['DO-1']]);
    expect(doNumbers(await (await get('?search=DO', COMPANY_2990.id)).json())).toEqual([['DO-3']]);
  });

  it('numbers the parcels of an SO without its cancelled ones, also when a filter hides some', async () => {
    await add({ do_number: 'DO-1', so_doc_no: 'SO-1', status: 'CANCELLED', courier_status: 'CANCELLED' });
    await add({ do_number: 'DO-2', so_doc_no: 'SO-1', courier_status: 'BOOKED' });
    await add({ do_number: 'DO-3', so_doc_no: 'SO-1', courier_status: 'DELIVERED' });
    const places = ({ salesOrders }: ParcelList) => salesOrders[0]?.parcels.map(({ doNumber, parcelNo, parcelCount }) => [doNumber, parcelNo, parcelCount]);
    expect(places(await list(''))).toEqual([
      ['DO-1', null, 2],
      ['DO-2', 1, 2],
      ['DO-3', 2, 2],
    ]);
    expect(places(await list('?status=delivered'))).toEqual([['DO-3', 2, 2]]);
  });

  it('gives the time of the scan as the time of Packed', async () => {
    await add({ do_number: 'DO-1', courier_status: 'PACKED', courier_status_at: '2026-12-22T01:00:00Z', courier_packed_at: '2026-12-22T03:00:00Z' });
    expect((await list('')).salesOrders[0]?.parcels[0]).toMatchObject({ statusLabel: 'Packed', statusAt: '2026-12-22T03:00:00.000Z' });
  });

  it('filters by several statuses, and by parcels not booked yet', async () => {
    await add({ do_number: 'DO-1', so_doc_no: 'SO-1' });
    await add({ do_number: 'DO-2', so_doc_no: 'SO-2', courier_status: 'BOOKED' });
    await add({ do_number: 'DO-3', so_doc_no: 'SO-3', courier_status: 'PACKED' });
    await add({ do_number: 'DO-4', so_doc_no: 'SO-4', courier_status: 'DELIVERED' });
    expect(doNumbers(await list('?status=BOOKED,packed'))).toEqual([['DO-3'], ['DO-2']]);
    expect(doNumbers(await list('?status=NOT_BOOKED'))).toEqual([['DO-1']]);
    expect(doNumbers(await list('?status=NOT_BOOKED,DELIVERED'))).toEqual([['DO-4'], ['DO-1']]);
  });

  it.each([
    ['SO number', 'so-2612'],
    ['DO number', 'do-88'],
    ['tracking number', 'spxmy77'],
    ['customer name', 'mei ling'],
  ])('finds a parcel by part of its %s, in any case', async (_label, search) => {
    await add({ do_number: 'DO-88', so_doc_no: 'SO-2612-001', debtor_name: 'Tan Mei Ling', courier_code: 'SPX', courier_tracking_no: 'SPXMY77' });
    await add({ do_number: 'DO-99', so_doc_no: 'SO-2701-001' });
    expect(doNumbers(await list(`?search=${encodeURIComponent(search)}`))).toEqual([['DO-88']]);
  });

  it.each(['%', '_', '\\', "' OR 1=1 --"])('looks for %s as plain text', async (search) => {
    await add({ do_number: 'DO-1', so_doc_no: 'SO-1', debtor_name: `Shop ${search}` });
    await add({ do_number: 'DO-2', so_doc_no: 'SO-2' });
    expect(doNumbers(await list(`?search=${encodeURIComponent(search)}`))).toEqual([['DO-1']]);
  });

  it('gives 50 SOs a page, newest first, and never splits an SO over two pages', async () => {
    const orders = Array.from({ length: 51 }, (_unused, index) => String(index + 1).padStart(3, '0'));
    const rows = orders.flatMap((number) =>
      ['A', 'B'].map((part) => ({ company_id: HOUZS.id, debtor_name: 'X', status: 'DRAFT', delivery_type: 'POSTAGE', do_number: `DO-${number}${part}`, so_doc_no: `SO-${number}` })),
    );
    await owner`INSERT INTO scm.delivery_orders ${owner(rows)}`;
    const first = await list('');
    const second = await list('?page=2');
    expect(first.totalSalesOrders).toBe(51);
    expect(first.salesOrders).toHaveLength(50);
    expect(first.salesOrders[0]?.soNumber).toBe('SO-051');
    expect(first.salesOrders.every(({ parcels }) => parcels.length === 2)).toBe(true);
    expect(doNumbers(second)).toEqual([['DO-001A', 'DO-001B']]);
    expect(await list('?page=3')).toEqual({ salesOrders: [], page: 3, pageSize: 50, totalSalesOrders: 51, soNumbersComplete: true });
  });

  it('shows a cancelled DO that was never booked as Cancelled, not red and not as not booked', async () => {
    await add({ do_number: 'DO-1', so_doc_no: 'SO-1', status: 'CANCELLED', courier_last_error_kind: 'DATA', courier_last_error_msg: 'Check the postcode.' });
    const all = await list('');
    expect(all.salesOrders[0]?.parcels[0]).toMatchObject({ doStatus: 'CANCELLED', status: null, statusLabel: 'Cancelled', needsAttention: false, parcelNo: null, parcelCount: 0 });
    expect(doNumbers(await list('?status=CANCELLED'))).toEqual([['DO-1']]);
    expect(doNumbers(await list('?status=NOT_BOOKED'))).toEqual([]);
  });

  it('does not show a cancelled DO red when its courier order is cancelled too', async () => {
    await add({ do_number: 'DO-1', so_doc_no: 'SO-1', status: 'CANCELLED', courier_status: 'CANCELLED', courier_last_error_kind: 'SYSTEM', courier_last_error_msg: 'Old.' });
    expect((await list('?status=CANCELLED')).salesOrders[0]?.parcels[0]).toMatchObject({ statusLabel: 'Cancelled', needsAttention: false });
  });

  it('does not show a cancelled DO red while no courier status is known (D5)', async () => {
    await add({ do_number: 'DO-1', so_doc_no: 'SO-1', status: 'CANCELLED', courier_order_ref: 'DO-1' });
    expect((await list('?status=CANCELLED')).salesOrders[0]?.parcels[0]).toMatchObject({ status: null, statusLabel: 'Cancelled', needsAttention: false });
  });

  it.each(['BOOKED', 'PACKED', 'IN_TRANSIT', 'DELIVERING', 'DELIVERED', 'PROBLEM'])('shows a cancelled DO red while its courier order is %s, because the courier may still come', async (status) => {
    await add({ do_number: 'DO-1', so_doc_no: 'SO-1', status: 'CANCELLED', courier_status: status });
    expect((await list(`?status=${status}`)).salesOrders[0]?.parcels[0]).toMatchObject({ status, needsAttention: true });
    expect(doNumbers(await list('?status=CANCELLED'))).toEqual([]);
  });

  it('keeps showing a failed courier action red while the DO is not cancelled', async () => {
    await add({ do_number: 'DO-1', so_doc_no: 'SO-1', courier_status: 'CANCELLED', courier_last_error_kind: 'SYSTEM', courier_last_error_msg: 'x' });
    await add({ do_number: 'DO-2', so_doc_no: 'SO-2', courier_status: 'BOOKED' });
    expect((await list('')).salesOrders.map(({ parcels }) => parcels[0]?.needsAttention)).toEqual([false, true]);
  });

  describe('filtering by one problem', () => {
    const problems = ['PICKUP_FAILED', 'ON_HOLD', 'DAMAGED', 'LOST', 'RETURNING', 'RETURN_FAILED', 'RETURNED'] as const;

    beforeEach(async () => {
      for (const problem of problems) {
        await add({ do_number: `DO-FAKE-${problem}`, so_doc_no: 'SO-1', courier_code: 'FAKE', courier_status: 'PROBLEM', courier_status_code: FakeStatusCode[problem] });
        await add({ do_number: `DO-SPX-${problem}`, so_doc_no: 'SO-1', courier_code: 'SPX', courier_status: 'PROBLEM', courier_status_code: SpxStatusCode[problem] });
      }
      await add({ do_number: 'DO-UNKNOWN', so_doc_no: 'SO-1', courier_code: 'SPX', courier_status: 'PROBLEM', courier_status_code: '8888' });
      await add({ do_number: 'DO-WRONG-COURIER', so_doc_no: 'SO-1', courier_code: 'FAKE', courier_status: 'PROBLEM', courier_status_code: SpxStatusCode.LOST });
      await add({ do_number: 'DO-MOVED-ON', so_doc_no: 'SO-1', courier_code: 'SPX', courier_status: 'DELIVERED', courier_status_code: SpxStatusCode.ON_HOLD });
      await add({ do_number: 'DO-BOOKED', so_doc_no: 'SO-1', courier_code: 'SPX', courier_status: 'BOOKED', courier_status_code: SpxStatusCode.PENDING_PICKUP });
    });

    it.each(problems)('finds only the %s parcels of both couriers, all with that label', async (problem) => {
      const answer = await list(`?status=${problem.toLowerCase()}`);
      expect(doNumbers(answer)).toEqual([[`DO-FAKE-${problem}`, `DO-SPX-${problem}`]]);
      const labels = answer.salesOrders[0]?.parcels.map(({ statusLabel }) => String(statusLabel).toUpperCase().replace(' ', '_'));
      expect(labels).toEqual([problem, problem]);
    });

    it('mixes with the other filters', async () => {
      expect(doNumbers(await list('?status=PICKUP_FAILED,BOOKED'))).toEqual([['DO-BOOKED', 'DO-FAKE-PICKUP_FAILED', 'DO-SPX-PICKUP_FAILED']]);
    });

    it('finds every problem with PROBLEM, also one with a code nobody knows', async () => {
      const found = doNumbers(await list('?status=PROBLEM'))[0] ?? [];
      expect(found).toHaveLength(problems.length * 2 + 2);
      expect(found).toEqual(expect.arrayContaining(['DO-UNKNOWN', 'DO-WRONG-COURIER']));
    });
  });

  describe('with the SOs of each parcel from the ERP', () => {
    const doId = (number: number) => `6f1c2a3e-0000-4000-8000-${String(number).padStart(12, '0')}`;
    const MIXED = doId(1);
    const SO_1 = 'HC-SO-2612-001';
    const SO_2 = 'HC-SO-2612-002';
    const UNIT_PRICE_SEN = 987_654;

    interface ErpState {
      soNumbers: Record<string, string[]>;
      dosOfSo: Record<string, string[]>;
      failing: 'lines' | 'search' | null;
    }

    const erpDown = () => Response.json({ error: 'load_failed', message: 'x' }, { status: 500 });

    function linesAnswer({ soNumbers, failing }: ErpState, url: URL): Response {
      const ids = (url.searchParams.get('ids') ?? '').split(',');
      if (failing === 'lines') return erpDown();
      if (ids.length > 100) return Response.json({ error: 'invalid_body', message: 'x' }, { status: 400 });
      const known = ids.filter((id) => id in soNumbers);
      return Response.json({ deliveryOrders: known.map((id) => ({ doId: id, soNumbers: soNumbers[id], lines: [{ itemCode: 'X', unitPriceSen: UNIT_PRICE_SEN }] })) });
    }

    function searchAnswer({ dosOfSo, failing }: ErpState, soNumber: string): Response {
      if (failing === 'search') return erpDown();
      const ids = dosOfSo[soNumber];
      if (ids === undefined) return Response.json({ error: 'not_found_in_company', message: 'x' }, { status: 404 });
      return Response.json({ soNumber, customerName: 'x', deliveryOrders: ids.map((id) => ({ doId: id })) });
    }

    const erpWith = (state: ErpState) =>
      fakeErp((request) => {
        const url = new URL(request.url);
        const searched = /\/sales-orders\/([^/]+)\/postage-delivery-orders$/.exec(url.pathname)?.[1];
        return searched === undefined ? linesAnswer(state, url) : searchAnswer(state, decodeURIComponent(searched));
      });

    async function ask(query: string, erp: ReturnType<typeof fakeErp>): Promise<{ answer: ParcelList; text: string }> {
      const pass = await signedPass(operationsClaims({ companies: [HOUZS] }), farFuture);
      const headers = { Authorization: `Bearer ${LOGIN_TOKEN}`, 'X-Session-Pass': pass };
      const response = await app.request(`/api/tms/parcels${query}`, { headers }, { ...env, ...erp.bindings });
      expect(response.status).toBe(200);
      const text = await response.text();
      return { answer: JSON.parse(text) as ParcelList, text };
    }

    const shown = ({ salesOrders }: ParcelList) => salesOrders.map(({ soNumber, parcels }) => [soNumber, ...parcels.map((parcel) => [parcel.doNumber, parcel['soNumbers']])]);
    const searchFor = (text: string) => `?search=${encodeURIComponent(text)}`;
    const mixed: ErpState = { soNumbers: { [MIXED]: [SO_1, SO_2], [doId(2)]: [SO_2] }, dosOfSo: { [SO_1]: [MIXED], [SO_2]: [MIXED, doId(2)] }, failing: null };

    beforeEach(async () => {
      await add({ id: MIXED, do_number: 'HC-DO-1', so_doc_no: SO_1 });
      await add({ id: doId(2), do_number: 'HC-DO-2', so_doc_no: SO_2 });
    });

    it("shows a mixed parcel once, in its own DO's group, with both SOs, and changes no total", async () => {
      const erp = erpWith(mixed);
      const { answer, text } = await ask('', erp);
      expect(shown(answer)).toEqual([
        [SO_2, ['HC-DO-2', [SO_2]]],
        [SO_1, ['HC-DO-1', [SO_1, SO_2]]],
      ]);
      expect(answer).toMatchObject({ totalSalesOrders: 2, soNumbersComplete: true });
      expect(answer.salesOrders.map(({ parcels }) => parcels[0]?.parcelCount)).toEqual([1, 1]);
      expect(text).not.toMatch(new RegExp(`${String(UNIT_PRICE_SEN)}|unitPrice`));
      expect(erp.requests).toHaveLength(1);
      expect(erp.requests[0]?.headers.get('X-Company-Id')).toBe(String(HOUZS.id));
      expect(erp.requests[0]?.headers.get('X-Acting-User')).toBe('42');
    });

    it.each([SO_2, SO_2.toLowerCase(), `  ${SO_2} `])('finds the mixed parcel by the whole number of its other SO, typed as "%s"', async (typed) => {
      const { answer } = await ask(searchFor(typed), erpWith(mixed));
      expect(doNumbers(answer)).toEqual([['HC-DO-2'], ['HC-DO-1']]);
      expect(answer).toMatchObject({ totalSalesOrders: 2, soNumbersComplete: true });
    });

    it.each(['HC-SO-2612-00', 'HC-DO', 'Test Customer'])('does not ask the ERP about "%s", which is not a whole SO number', async (typed) => {
      const erp = erpWith(mixed);
      const { answer } = await ask(searchFor(typed), erp);
      expect(doNumbers(answer)).toEqual([['HC-DO-2'], ['HC-DO-1']]);
      expect(erp.requests.map(({ url }) => new URL(url).pathname)).toEqual(['/internal/tms/delivery-orders/lines']);
    });

    it('never shows a DO the ERP names that is of another company, not postage, or outside the status filter', async () => {
      await add({ id: doId(3), do_number: 'HC-DO-3', so_doc_no: 'HC-SO-2612-003', company_id: COMPANY_2990.id, courier_status: 'BOOKED' });
      await add({ id: doId(4), do_number: 'HC-DO-4', so_doc_no: 'HC-SO-2612-004', delivery_type: 'LORRY', courier_status: 'BOOKED' });
      await add({ id: doId(5), do_number: 'HC-DO-5', so_doc_no: 'HC-SO-2612-005', courier_status: 'BOOKED' });
      const ids = [MIXED, doId(3), doId(4), doId(5)];
      const erp = erpWith({ soNumbers: { [doId(5)]: ['HC-SO-2612-005', 'HC-SO-2612-009'] }, dosOfSo: { 'HC-SO-2612-009': ids }, failing: null });
      const { answer } = await ask(`${searchFor('HC-SO-2612-009')}&status=BOOKED`, erp);
      expect(shown(answer)).toEqual([['HC-SO-2612-005', ['HC-DO-5', ['HC-SO-2612-005', 'HC-SO-2612-009']]]]);
      expect(answer).toMatchObject({ totalSalesOrders: 1, soNumbersComplete: true });
    });

    it('changes nothing when the ERP does not know the SO', async () => {
      const { answer } = await ask(searchFor('HC-SO-2612-001'), erpWith({ ...mixed, dosOfSo: {} }));
      expect(doNumbers(answer)).toEqual([['HC-DO-1']]);
      expect(answer).toMatchObject({ totalSalesOrders: 1, soNumbersComplete: true });
    });

    it('counts and pages the parcels found through the ERP, and asks about 100 DOs at a time', async () => {
      await owner`TRUNCATE scm.delivery_orders`;
      const orders = Array.from({ length: 51 }, (_unused, index) => index + 1);
      const parcels = orders.flatMap((order) => [1, 2, 3].map((part) => ({ id: doId(order * 10 + part), order, part })));
      const rows = parcels.map(({ id, order, part }) => ({
        id,
        company_id: HOUZS.id,
        debtor_name: 'X',
        status: 'DRAFT',
        delivery_type: 'POSTAGE',
        do_number: `HC-DO-${String(order).padStart(3, '0')}-${String(part)}`,
        so_doc_no: `HC-SO-2611-${String(order).padStart(3, '0')}`,
      }));
      await owner`INSERT INTO scm.delivery_orders ${owner(rows)}`;
      const soNumbers = Object.fromEntries(parcels.map(({ id }) => [id, [SO_2]]));
      const erp = erpWith({ soNumbers, dosOfSo: { [SO_2]: parcels.map(({ id }) => id) }, failing: null });
      const { answer: first } = await ask(searchFor(SO_2), erp);
      expect(first).toMatchObject({ totalSalesOrders: 51, soNumbersComplete: true });
      expect(first.salesOrders).toHaveLength(50);
      expect(first.salesOrders.flatMap(({ parcels: group }) => group).every((parcel) => JSON.stringify(parcel['soNumbers']) === JSON.stringify([SO_2]))).toBe(true);
      expect(erp.requests.map(({ url }) => new URL(url).searchParams.get('ids')?.split(',').length)).toEqual([undefined, 100, 50]);
      const { answer: second } = await ask(`${searchFor(SO_2)}&page=2`, erp);
      expect(second).toMatchObject({ totalSalesOrders: 51, soNumbersComplete: true });
      expect(doNumbers(second)).toEqual([['HC-DO-001-1', 'HC-DO-001-2', 'HC-DO-001-3']]);
    });

    describe('while the ERP does not answer', () => {
      it.each([
        ['the SOs of the parcels', 'lines', [['HC-DO-2'], ['HC-DO-1']], [[SO_2], [SO_1]]],
        ['the search', 'search', [['HC-DO-2']], [[SO_2]]],
      ] as const)('still opens the list without %s, and says it may be incomplete', async (_label, failing, found, soNumbers) => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
          const { answer } = await ask(searchFor(SO_2), erpWith({ ...mixed, failing }));
          expect(doNumbers(answer)).toEqual(found);
          expect(answer.salesOrders.map(({ parcels }) => parcels[0]?.['soNumbers'])).toEqual(soNumbers);
          expect(answer.soNumbersComplete).toBe(false);
          expect(log).toHaveBeenCalledOnce();
          expect(JSON.stringify(log.mock.calls)).not.toContain(TEST_SERVICE_TOKEN);
        } finally {
          log.mockRestore();
        }
      });

      it('still opens the list when both calls are lost', async () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
          const lost = fakeErp(() => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')));
          const { answer } = await ask(searchFor(SO_1), lost);
          expect(shown(answer)).toEqual([[SO_1, ['HC-DO-1', [SO_1]]]]);
          expect(answer).toMatchObject({ totalSalesOrders: 1, soNumbersComplete: false });
          expect(lost.requests).toHaveLength(2);
        } finally {
          log.mockRestore();
        }
      });
    });

    it('says the SOs may be incomplete when the ERP leaves out a parcel', async () => {
      const { answer } = await ask('', erpWith({ ...mixed, soNumbers: { [doId(2)]: [SO_2] } }));
      expect(shown(answer)).toEqual([
        [SO_2, ['HC-DO-2', [SO_2]]],
        [SO_1, ['HC-DO-1', [SO_1]]],
      ]);
      expect(answer.soNumbersComplete).toBe(false);
    });
  });

  it('offers exactly the status filters in the API contract', async () => {
    const response = await get('?status=LOST_IN_SPACE', HOUZS.id);
    expect(response.status).toBe(400);
    const { message } = await response.json<{ message: string }>();
    const filter = spec.paths['/parcels'].get.parameters.find(({ name }) => name === 'status')?.schema;
    expect(message.replace('Status must be one of ', '').replace('.', '').split(', ').sort()).toEqual([...(filter && 'items' in filter ? filter.items.enum : [])].sort());
  });

  it('answers with exactly the fields in the API contract', async () => {
    await add({ do_number: 'DO-1', so_doc_no: 'SO-1' });
    const answer = await list('');
    const { ParcelList: listSchema, SalesOrderParcels, Parcel: parcelSchema } = spec.components.schemas;
    expect(Object.keys(answer).sort()).toEqual([...listSchema.required].sort());
    expect(Object.keys(answer.salesOrders[0] ?? {}).sort()).toEqual([...SalesOrderParcels.required].sort());
    expect(Object.keys(answer.salesOrders[0]?.parcels[0] ?? {}).sort()).toEqual([...parcelSchema.required].sort());
  });
});
