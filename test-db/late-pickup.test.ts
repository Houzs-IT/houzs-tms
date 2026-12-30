import { createScheduledController } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import spec from '../contracts/tms.openapi.json';
import worker from '../src/index';
import { DO_1, DO_2, HYPERDRIVE, STAGING, WATCHED, addDraft, call, erpWith, noAnswer, owner, queue, resetTables, savedDo, type Erp } from './booking-helpers';

const HOUR = 3_600_000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const PACKED = { status: 'LOADED', courier_code: 'SPX', courier_tracking_no: 'SPXMY000000000001', courier_status: 'PACKED', courier_status_code: '1001', courier_status_at: hoursAgo(90) };
const LATE = { ...PACKED, courier_packed_at: hoursAgo(80), courier_pickup_slot_start: hoursAgo(30), courier_pickup_slot_end: hoursAgo(25) };

const runTimer = async (erp: Erp = erpWith({})) => {
  await worker.scheduled(createScheduledController({ cron: '*/15 * * * *', scheduledTime: new Date() }), { ...env, HYPERDRIVE, ...STAGING, COMPANIES: [WATCHED], BOOKING_QUEUE: queue, ...erp.bindings });
  return erp;
};

async function listed(status: string): Promise<string[]> {
  const { json } = await call('GET', `/parcels?status=${status}`, { erp: erpWith({}) });
  return (json['salesOrders'] as { parcels: { doNumber: string }[] }[]).flatMap(({ parcels }) => parcels.map(({ doNumber }) => doNumber));
}

beforeEach(async () => {
  await resetTables();
  await owner`INSERT INTO tms.settings (company_id, last_status_check_at) VALUES (1, now())`;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a packed parcel the courier has not collected (owner, 2026-12-30)', () => {
  it('rings the bell once, and changes nothing on the DO', async () => {
    const slot = { courier_pickup_slot_start: '2026-12-16T01:00:00Z', courier_pickup_slot_end: '2026-12-16T04:00:00Z' };
    await addDraft(DO_1, { ...PACKED, ...slot, courier_packed_at: '2026-12-15T02:30:00Z', so_doc_no: 'SO-1' });
    const before = await savedDo(DO_1);
    const erp = await runTimer();
    await runTimer(erp);
    expect(erp.alerts()).toEqual([
      {
        kind: 'COURIER_PROBLEM',
        doId: DO_1,
        title: 'Parcel DO-1: not collected yet',
        body: 'Parcel DO-1 of SO-1 was packed on 15 Dec 2026, 10:30. The pickup was booked for 16 Dec 2026, 09:00 to 12:00, but SPX has not said that it collected the parcel. Please check whether it is still in the warehouse, and ask SPX.',
        dedupeKey: `COURIER_PROBLEM:${DO_1}:PICKUP_LATE`,
      },
    ]);
    expect(await savedDo(DO_1)).toEqual(before);
  });

  it('leaves out the pickup time when the DO has none', async () => {
    await addDraft(DO_1, { ...PACKED, courier_packed_at: hoursAgo(25) });
    expect((await runTimer()).alerts()).toMatchObject([{ body: expect.stringMatching(/^Parcel DO-1 was packed on .{17,18}\. SPX has not said that it collected the parcel\. /) as string }]);
  });

  it.each([
    ['packed long ago, and a day after the pickup time', LATE, true],
    ['packed long ago, but the pickup time ended less than a day ago', { ...LATE, courier_pickup_slot_end: hoursAgo(23) }, false],
    ['packed long ago, for a pickup that is still to come', { ...LATE, courier_pickup_slot_start: hoursAgo(-20), courier_pickup_slot_end: hoursAgo(-23) }, false],
    ['packed after the pickup time, less than a day ago', { ...LATE, courier_packed_at: hoursAgo(23) }, false],
    ['packed after the pickup time, over a day ago', { ...LATE, courier_packed_at: hoursAgo(24.1) }, true],
    ['not packed', { ...LATE, courier_status: 'BOOKED', courier_packed_at: null }, false],
    ['collected', { ...LATE, status: 'IN_TRANSIT', courier_status: 'IN_TRANSIT', courier_status_code: '2001' }, false],
    ['with a failed pickup', { ...LATE, courier_status: 'PROBLEM', courier_status_code: '5001' }, false],
    ['that staff asked to cancel', { ...LATE, courier_cancel_reason: 'Customer changed the address' }, false],
    ['of a cancelled DO', { ...LATE, status: 'CANCELLED' }, false],
    ['of a lorry DO', { ...LATE, delivery_type: 'LORRY' }, false],
  ])('treats a parcel %s the same in the list and for the bell', async (_label, columns, isLate) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await addDraft(DO_1, columns);
    expect(await listed('pickup_late')).toEqual(isLate ? ['DO-1'] : []);
    const late = (await runTimer()).alerts().filter((alert) => JSON.stringify(alert).includes(':PICKUP_LATE'));
    expect(late).toHaveLength(isLate ? 1 : 0);
  });

  it.each([
    ['was collected before', '2001', 'IN_TRANSIT', PACKED.courier_tracking_no, false],
    ['was damaged on the way', '5002', 'PROBLEM', PACKED.courier_tracking_no, false],
    ['had a failed pickup before', '5001', 'PROBLEM', PACKED.courier_tracking_no, true],
    ['had an earlier courier order that was collected', '2001', 'IN_TRANSIT', 'SPXMY000000000009', true],
  ])('reads all statuses of a parcel that shows Packed again: one that %s (D5)', async (_label, code, status, trackingNo, isLate) => {
    await addDraft(DO_1, LATE);
    await owner`INSERT INTO tms.courier_status_events (company_id, delivery_order_id, courier_code, tracking_no, status_code, courier_status, occurred_at, received_at, source, raw, processed_at, notified_at)
      VALUES (1, ${DO_1}, 'SPX', ${trackingNo}, ${code}, ${status}, ${hoursAgo(28)}, now(), 'WEBHOOK', '{}', now(), now())`;
    expect(await listed('PICKUP_LATE')).toEqual(isLate ? ['DO-1'] : []);
    expect((await runTimer()).alerts()).toHaveLength(isLate ? 1 : 0);
  });

  it('tries again on the next run after a bell that did not ring', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await addDraft(DO_1, LATE);
    const erp = await runTimer(erpWith({ alert: noAnswer }));
    erp.rules.alert = null;
    await runTimer(erp);
    await runTimer(erp);
    expect(erp.alerts()).toHaveLength(2);
  });

  it('stays in the list after the bell, with its own status, and is found together with others', async () => {
    await addDraft(DO_1, LATE);
    await addDraft(DO_2, { status: 'LOADED', courier_code: 'SPX', courier_tracking_no: 'SPXMY000000000002', courier_status: 'BOOKED', courier_status_code: '1001' });
    await runTimer();
    expect(await listed('PICKUP_LATE')).toEqual(['DO-1']);
    expect(await listed('PACKED')).toEqual(['DO-1']);
    expect(await listed('PICKUP_LATE,BOOKED')).toEqual(expect.arrayContaining(['DO-1', 'DO-2']));
  });

  it('never rings for another company', async () => {
    await addDraft(DO_1, { ...LATE, company_id: 2 });
    expect((await runTimer()).alerts()).toEqual([]);
  });

  it('is a filter in the contract', () => {
    const status = spec.paths['/parcels'].get.parameters.find(({ name }) => name === 'status');
    expect(JSON.stringify(status)).toContain('"PICKUP_LATE"');
  });
});
