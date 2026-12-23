import { env, exports } from 'cloudflare:workers';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { beforeEach, describe, expect, it } from 'vitest';
import spec from '../contracts/tms.openapi.json';
import { openDatabase } from '../src/db/client';
import { findParcels } from '../src/db/parcels';
import { COMPANY_2990, HOUZS, LOGIN_TOKEN, operationsClaims, signedPass } from '../test/auth/passes';

const { TEST_OWNER_DATABASE, HYPERDRIVE } = env as unknown as { TEST_OWNER_DATABASE: string; HYPERDRIVE: { connectionString: string } };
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

  it('sends every query as a prepared statement, because Hyperdrive can hang on others', async () => {
    const db = openDatabase(HYPERDRIVE.connectionString);
    await findParcels(db, HOUZS.id, { search: 'x', statuses: [], page: 1 });
    const [prepared] = await db.execute<{ statements: number }>(sql`SELECT count(*)::int AS statements FROM pg_prepared_statements`);
    expect(prepared?.statements).toBe(2);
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
