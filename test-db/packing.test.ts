import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import spec from '../contracts/tms.openapi.json';
import { inCompany } from '../src/db/client';
import { saveLatestStatus } from '../src/db/status-events';
import { CourierCode, CourierStatus } from '../src/courier/courier';
import { isCollected } from '../src/courier/status-label';
import { DO_1, DO_2, DO_3, HYPERDRIVE, KL, PG, addDraft, addManyDrafts, call, erpWith, noAnswer, owner, resetTables, savedDo, type Erp } from './booking-helpers';

const SPX_NO = 'SPXMY000000000001';
const BOOKED_AT = '2026-12-20T01:00:00Z';
const BOOKED = { status: 'LOADED', courier_code: 'SPX', courier_order_ref: 'DO-1', courier_tracking_no: SPX_NO, courier_status: 'BOOKED', courier_status_code: '1001', courier_status_at: BOOKED_AT };
const booked = (n: number, more: object = {}) => ({ ...BOOKED, courier_order_ref: `DO-${String(n)}`, courier_tracking_no: `SPXMY00000000000${String(n)}`, ...more });
const FAILED_PICKUP = { courier_status: 'PROBLEM', courier_status_code: '5001', courier_status_at: '2026-12-21T01:00:00Z' };
const PACKED = { courier_status: 'PACKED', courier_packed_at: '2026-12-21T01:43:00Z', courier_packed_by: 7 };
const ASKED = { courier_cancel_reason: 'Customer changed the address' };

const scan = (erp: Erp, trackingNo: unknown = SPX_NO, more: { warehouseId?: unknown; companyId?: number; capabilities?: string[]; settings?: object } = {}) => {
  const { warehouseId = KL, ...others } = more;
  return call('POST', '/parcels/scan', { erp, body: { trackingNo, warehouseId }, ...others });
};
const toPack = (erp: Erp, query = '', more: object = {}) => call('GET', `/parcels/to-pack${query}`, { erp, ...more });
const scans = () => owner`SELECT company_id, delivery_order_id, warehouse_id, scanned_by FROM tms.courier_scan_log ORDER BY created_at`;
const doIdsIn = (list: unknown) => (list as { doId: string }[]).map(({ doId }) => doId);
const packedColumns = async () => {
  const row: Record<string, unknown> = await savedDo(DO_1);
  return { status: row['courier_status'], at: row['courier_packed_at'], by: row['courier_packed_by'] };
};

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await resetTables();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /api/tms/parcels/scan', () => {
  it('marks the parcel packed, says who and when, and tells the ERP nothing about stock', async () => {
    await addDraft(DO_1, BOOKED);
    const erp = erpWith({});
    const { status, json } = await scan(erp, ` ${SPX_NO.toLowerCase()} `);
    expect([status, json]).toMatchObject([
      200,
      {
        result: 'PACKED',
        message: 'Packed. Put it with the parcels for pickup.',
        otherWarehouse: null,
        parcel: { doId: DO_1, doNumber: 'DO-1', soNumbers: ['SO-1'], parcelNo: 1, parcelCount: 1, customerName: 'Test Customer', items: [{ name: 'Pillow', quantity: 2 }], courier: 'SPX', trackingNo: SPX_NO, status: 'PACKED', statusLabel: 'Packed', packedByUserId: 42 },
      },
    ]);
    expect(await savedDo(DO_1)).toMatchObject({ status: 'LOADED', courier_status: 'PACKED', courier_status_code: '1001', courier_status_at: new Date(BOOKED_AT), courier_packed_at: expect.any(Date) as Date });
    expect(json['parcel']).toMatchObject({ statusAt: (json['parcel'] as { packedAt: string }).packedAt });
    expect(erp.calls.map(({ path }) => path)).toEqual(['/delivery-orders/lines']);
    expect(await scans()).toMatchObject([{ delivery_order_id: DO_1, warehouse_id: KL }]);
  });

  it('shows no phone, address or price', async () => {
    await addDraft(DO_1, BOOKED);
    const shown = [JSON.stringify((await scan(erpWith({}))).json), JSON.stringify((await toPack(erpWith({}))).json)];
    for (const text of shown) for (const secret of ['012-345', 'Jalan Contoh', '50000', '11800']) expect(text).not.toContain(secret);
  });

  it('says when it was packed already, and only writes down the second scan', async () => {
    await addDraft(DO_1, { ...BOOKED, ...PACKED });
    const before = await savedDo(DO_1);
    expect((await scan(erpWith({}))).json).toMatchObject({ result: 'ALREADY_PACKED', message: 'This parcel was already packed on 21 Dec 2026, 09:43. Nothing changed.', parcel: { packedByUserId: 7 } });
    expect(await savedDo(DO_1)).toEqual(before);
    expect(await scans()).toHaveLength(1);
  });

  it('packs it once when two phones scan it together', async () => {
    await addDraft(DO_1, BOOKED);
    const answers = await Promise.all([scan(erpWith({})), scan(erpWith({}))]);
    expect(answers.map(({ json }) => json['result']).toSorted()).toEqual(['ALREADY_PACKED', 'PACKED']);
    expect(await scans()).toHaveLength(2);
  });

  it.each([
    ['its DO is cancelled', { status: 'CANCELLED' }, 'CANCELLED', 'Do not give this parcel to SPX.'],
    ['its courier order is cancelled', { courier_status: 'CANCELLED' }, 'CANCELLED', 'Do not give this parcel to SPX.'],
    ['staff asked to cancel it', ASKED, 'CANCEL_ASKED', 'Do not give this parcel to SPX yet.'],
    ['staff asked to cancel it after it was packed', { ...ASKED, ...PACKED }, 'CANCEL_ASKED', 'Do not give this parcel to SPX yet.'],
    ['SPX has it already', { courier_status: 'IN_TRANSIT', courier_status_code: '2001' }, 'COLLECTED', 'SPX already collected this parcel.'],
    ['SPX lost it on the way', { courier_status: 'PROBLEM', courier_status_code: '3001' }, 'COLLECTED', 'SPX already collected this parcel.'],
  ])('changes nothing when %s', async (_label, columns, result, message) => {
    await addDraft(DO_1, { ...BOOKED, ...columns });
    const before = await savedDo(DO_1);
    expect((await scan(erpWith({}))).json).toMatchObject({ result, message: expect.stringContaining(message) as string, parcel: { doId: DO_1 } });
    expect(await savedDo(DO_1)).toEqual(before);
  });

  it('knows from an earlier step that SPX collected it, and the list knows it too', async () => {
    await addDraft(DO_1, { ...BOOKED, ...FAILED_PICKUP });
    await addDraft(DO_2, booked(2, FAILED_PICKUP));
    await owner`
      INSERT INTO tms.courier_status_events (company_id, delivery_order_id, courier_code, tracking_no, status_code, courier_status, occurred_at, received_at, source, raw)
      VALUES (1, ${DO_1}, 'SPX', ${SPX_NO}, '2001', 'IN_TRANSIT', '2026-12-21T00:00:00Z', now(), 'WEBHOOK', '{}')`;
    expect((await scan(erpWith({}))).json).toMatchObject({ result: 'COLLECTED' });
    expect(await packedColumns()).toEqual({ status: 'PROBLEM', at: null, by: null });
    expect(doIdsIn((await toPack(erpWith({}))).json['toPack'])).toEqual([DO_2]);
  });

  it('writes down the scan after a failed pickup, and the parcel stays red', async () => {
    await addDraft(DO_1, { ...BOOKED, ...FAILED_PICKUP });
    expect((await scan(erpWith({}))).json).toMatchObject({ result: 'PACKED', parcel: { status: 'PROBLEM', statusLabel: 'Pickup Failed' } });
    expect(await packedColumns()).toEqual({ status: 'PROBLEM', at: expect.any(Date) as Date, by: '42' });
    expect((await scan(erpWith({}))).json).toMatchObject({ result: 'ALREADY_PACKED' });
  });

  it('packs a parcel SPX has while the ERP is still behind', async () => {
    await addDraft(DO_1, { ...BOOKED, status: 'DRAFT', courier_last_error_kind: 'SYSTEM', courier_last_error_msg: 'x' });
    expect((await scan(erpWith({}))).json).toMatchObject({ result: 'PACKED' });
  });

  it.each([
    ['nobody knows', 'SPXMY999', {}],
    ['another company has', SPX_NO, { companyId: 2 }],
  ])('finds no parcel for a barcode that %s, and changes nothing', async (_label, trackingNo, more) => {
    await addDraft(DO_1, BOOKED);
    expect(await scan(erpWith({}), trackingNo, more)).toMatchObject({ status: 200, json: { result: 'NOT_FOUND', parcel: null, otherWarehouse: null } });
    expect(await packedColumns()).toEqual({ status: 'BOOKED', at: null, by: null });
    expect(await scans()).toEqual([]);
  });

  it('packs a parcel of another warehouse too, and says whose it is', async () => {
    await addDraft(DO_1, BOOKED);
    expect((await scan(erpWith({}), SPX_NO, { warehouseId: PG.toUpperCase() })).json).toMatchObject({
      result: 'PACKED',
      message: 'Packed. SPX collects it at KL Warehouse, so do not put it with the parcels here.',
      otherWarehouse: { id: KL, code: 'KL', name: 'KL Warehouse' },
    });
    expect(await scans()).toMatchObject([{ warehouse_id: PG }]);
  });

  it('packs nothing for a warehouse the company does not have', async () => {
    await addDraft(DO_1, BOOKED);
    expect(await scan(erpWith({}), SPX_NO, { warehouseId: crypto.randomUUID() })).toMatchObject({ status: 404, json: { error: 'warehouse_not_found' } });
    expect([await packedColumns(), await scans()]).toEqual([{ status: 'BOOKED', at: null, by: null }, []]);
  });

  it('packs without the ERP, and leaves out what only the ERP knows', async () => {
    await addDraft(DO_1, { ...BOOKED, so_doc_no: 'SO-9' });
    const erp = erpWith({ lines: noAnswer, warehouses: noAnswer });
    expect((await scan(erp, SPX_NO, { warehouseId: PG })).json).toMatchObject({
      result: 'PACKED',
      message: 'Packed. SPX collects it at another warehouse, so do not put it with the parcels here.',
      otherWarehouse: { id: KL, code: null, name: null },
      parcel: { items: null, soNumbers: ['SO-9'] },
    });
  });

  it('is for Load or Courier manage only', async () => {
    await addDraft(DO_1, BOOKED);
    expect((await scan(erpWith({}), SPX_NO, { capabilities: ['scm.access', 'scm.do.courier_view'] })).status).toBe(403);
    expect((await toPack(erpWith({}), '', { capabilities: ['scm.access', 'scm.do.courier_view'] })).status).toBe(403);
    expect((await scan(erpWith({}), SPX_NO, { capabilities: ['scm.access', 'scm.do.load'] })).json).toMatchObject({ result: 'PACKED' });
  });

  it.each([
    ['no tracking number', '', KL],
    ['a number for a tracking number', 5, KL],
    ['a very long one', 'X'.repeat(101), KL],
    ['no warehouse', SPX_NO, null],
    ['a warehouse code', SPX_NO, 'KL'],
  ])('answers 400 to %s', async (_label, trackingNo, warehouseId) => {
    expect(await scan(erpWith({}), trackingNo, { warehouseId })).toMatchObject({ status: 400, json: { error: 'invalid_body' } });
  });

  it('says 503 without a database', async () => {
    const settings = { HYPERDRIVE: undefined };
    expect([(await scan(erpWith({}), SPX_NO, { settings })).status, (await toPack(erpWith({}), '', { settings })).status]).toEqual([503, 503]);
  });
});

describe('what the courier says after the scan (D5)', () => {
  const say = (status: CourierStatus, statusCode: string, at: string | null) =>
    inCompany(HYPERDRIVE.connectionString, 1, (db) => saveLatestStatus(db, 1, DO_1, { status, statusCode, statusAt: at === null ? null : new Date(at), hasParcel: isCollected(CourierCode.SPX, status, statusCode) }));
  const shown = async () => (await savedDo(DO_1))['courier_status'] as string;

  it.each([
    ['a pickup from before a late scan', CourierStatus.IN_TRANSIT, '2001', '2026-12-20T02:00:00Z'],
    ['a pickup without a time', CourierStatus.IN_TRANSIT, '2001', null],
    ['a failed pickup', CourierStatus.PROBLEM, '5001', '2026-12-21T02:00:00Z'],
    ['a cancel', CourierStatus.CANCELLED, '7001', '2026-12-01T02:00:00Z'],
  ])('shows %s instead of Packed', async (_label, status, statusCode, at) => {
    await addDraft(DO_1, BOOKED);
    await scan(erpWith({}));
    await say(status, statusCode, at);
    expect(await shown()).toBe(status);
  });

  it('shows a pickup too when the parcel had no courier code or time yet', async () => {
    await addDraft(DO_1, { ...BOOKED, courier_status_code: null, courier_status_at: '2026-12-22T01:00:00Z' });
    await scan(erpWith({}));
    await say(CourierStatus.IN_TRANSIT, '2001', '2026-12-22T00:59:00Z');
    expect(await shown()).toBe('IN_TRANSIT');
  });

  it('stays packed when SPX says again that it is booked, also after a failed pickup', async () => {
    await addDraft(DO_1, BOOKED);
    await scan(erpWith({}));
    await say(CourierStatus.BOOKED, '1001', '2026-12-20T03:00:00Z');
    expect(await shown()).toBe('PACKED');
    await say(CourierStatus.PROBLEM, '5001', '2026-12-21T02:00:00Z');
    await say(CourierStatus.BOOKED, '1001', '2026-12-21T03:00:00Z');
    expect(await shown()).toBe('PACKED');
  });

  it('goes on showing Booked for a parcel nobody scanned', async () => {
    await addDraft(DO_1, BOOKED);
    await say(CourierStatus.BOOKED, '1001', '2026-12-20T03:00:00Z');
    expect(await shown()).toBe('BOOKED');
  });
});

describe('GET /api/tms/parcels/to-pack', () => {
  const slot = (day: number) => ({ courier_pickup_slot_start: `2026-12-${String(day)}T01:00:00Z`, courier_pickup_slot_end: `2026-12-${String(day)}T04:00:00Z` });

  it('lists what is not packed yet, the earliest pickup first, and apart what is packed and still here', async () => {
    await addDraft(DO_1, { ...booked(1), ...slot(29) });
    await addDraft(DO_2, { ...booked(2), ...slot(28) });
    await addDraft(DO_3, { ...booked(3), ...slot(27), ...PACKED });
    const { status, json } = await toPack(erpWith({}));
    expect(status).toBe(200);
    expect([doIdsIn(json['toPack']), doIdsIn(json['packed'])]).toEqual([[DO_2, DO_1], [DO_3]]);
    expect((json['toPack'] as unknown[])[0]).toMatchObject({ customerName: 'Test Customer', items: [{ name: 'Pillow', quantity: 2 }], pickupSlot: { start: '2026-12-28T01:00:00.000Z', end: '2026-12-28T04:00:00.000Z' }, packedAt: null });
    expect(json['warehouses']).toEqual([
      { id: KL, code: 'KL', name: 'KL Warehouse' },
      { id: PG, code: 'PG', name: 'PG Warehouse' },
    ]);
  });

  it('keeps a failed pickup, and leaves out what SPX has, what is cancelled and what has no order', async () => {
    const others = [{ courier_status: 'IN_TRANSIT', courier_status_code: '2001' }, { status: 'CANCELLED' }, { courier_status: 'CANCELLED' }, ASKED, { courier_status: 'PROBLEM', courier_status_code: '3001' }];
    for (const [index, columns] of others.entries()) await addDraft(crypto.randomUUID(), { ...booked(index + 3, columns), do_number: `DO-X${String(index)}` });
    await addDraft(DO_1, booked(1, FAILED_PICKUP));
    await addDraft(DO_2, {});
    const { json } = await toPack(erpWith({}));
    expect([doIdsIn(json['toPack']), json['packed']]).toEqual([[DO_1], []]);
  });

  it('shows one warehouse, and never another company', async () => {
    await addDraft(DO_1, booked(1));
    await addDraft(DO_2, { ...booked(2), warehouse_id: PG });
    await addDraft(DO_3, { ...booked(3), company_id: 2 });
    expect(doIdsIn((await toPack(erpWith({}))).json['toPack'])).toEqual([DO_1, DO_2]);
    expect(doIdsIn((await toPack(erpWith({}), `?warehouseId=${PG.toUpperCase()}`)).json['toPack'])).toEqual([DO_2]);
    expect(await toPack(erpWith({}), '?warehouseId=PG')).toMatchObject({ status: 400, json: { error: 'invalid_query' } });
  });

  it('opens without the ERP', async () => {
    await addDraft(DO_1, booked(1));
    expect((await toPack(erpWith({ lines: noAnswer, warehouses: noAnswer }))).json).toMatchObject({ warehouses: null, toPack: [{ doId: DO_1, items: null }] });
  });

  it('asks the ERP for at most 100 parcels in one call', async () => {
    await addManyDrafts(101, (n) => ({ ...BOOKED, courier_order_ref: `DO-${String(n)}`, courier_tracking_no: `SPXMY${String(n)}` }));
    const erp = erpWith({});
    const { json } = await toPack(erp);
    expect((json['toPack'] as { items: unknown }[]).every(({ items }) => items !== null)).toBe(true);
    expect(erp.pathsCalled().filter((path) => path === '/delivery-orders/lines')).toHaveLength(2);
  });
});

describe('the contract', () => {
  it('has every field of the answers', async () => {
    await addDraft(DO_1, BOOKED);
    const { json: list } = await toPack(erpWith({}));
    const { json: scanned } = await scan(erpWith({}));
    const { ParcelToPack, ParcelsToPack, ScanResult } = spec.components.schemas;
    const parcel = (list['toPack'] as object[])[0] ?? {};
    const fields = (value: unknown) => Object.keys(value as object).toSorted();
    expect([fields(list), fields(parcel), fields(scanned)]).toEqual([ParcelsToPack.required.toSorted(), ParcelToPack.required.toSorted(), ScanResult.required.toSorted()]);
    expect([fields(ParcelsToPack.properties), fields(ParcelToPack.properties), fields(ScanResult.properties)]).toEqual([fields(list), fields(parcel), fields(scanned)]);
  });
});
