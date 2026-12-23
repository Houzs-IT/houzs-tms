import { env, exports } from 'cloudflare:workers';
import postgres from 'postgres';
import { beforeEach, describe, expect, it } from 'vitest';
import spec from '../contracts/tms.openapi.json';
import { FakeStatusCode } from '../src/courier/fake/statuses';
import { SpxStatusCode } from '../src/courier/spx/statuses';
import { COMPANY_2990, HOUZS, LOGIN_TOKEN, operationsClaims, signedPass } from '../test/auth/passes';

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
      salesOrders: [
        {
          soNumber: 'HC-SO-2612-001',
          parcels: [
            {
              doId: expect.any(String) as unknown,
              doNumber: 'HC-DO-2612-001',
              doStatus: 'DRAFT',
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
              bookedAt: '2026-12-21T03:00:00.000Z',
              pickupSlot: { start: '2026-12-22T02:00:00.000Z', end: '2026-12-22T11:00:00.000Z' },
              weightG: 1500,
              billedWeightG: 2000,
              feeEstimateSen: 950,
              feeActualSen: 1100,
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
    expect(await list('?page=3')).toEqual({ salesOrders: [], page: 3, pageSize: 50, totalSalesOrders: 51 });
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
