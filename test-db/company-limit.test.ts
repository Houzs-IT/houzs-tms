import { setEgressLogger } from '@houzs-it/egress-tracking';
import { env } from 'cloudflare:workers';
import { sql } from 'drizzle-orm';
import postgres, { type Parameter, type TransactionSql } from 'postgres';
import { beforeEach, describe, expect, it } from 'vitest';
import { inCompany } from '../src/db/client';
import { findParcels } from '../src/db/parcels';
import { deliveryOrders } from '../src/db/schema';

const { TEST_OWNER_DATABASE, HYPERDRIVE } = env as unknown as { TEST_OWNER_DATABASE: string; HYPERDRIVE: { connectionString: string } };
const owner = postgres(TEST_OWNER_DATABASE, { max: 1, prepare: false, fetch_types: false });
const tmsApp = postgres(HYPERDRIVE.connectionString, { max: 1, fetch_types: false });

const HOUZS = 1;
const COMPANY_2990 = 2;
const REFUSED = { code: '42501' };
const SOME_ID = '8a2b4c6d-0000-4000-8000-000000000003';
const LINK_ID = '8a2b4c6d-0000-4000-8000-00000000000';

function forCompany<T>(companyId: number, work: (tx: TransactionSql) => Promise<T>) {
  return tmsApp.begin(async (tx) => {
    await tx`SELECT set_config('tms.company_id', ${String(companyId)}, true)`;
    return work(tx);
  });
}

const withoutCompany = <T>(work: (tx: TransactionSql) => Promise<T>) => tmsApp.begin(work);

const SAMPLES: Record<string, (companyId: number) => Record<string, string | number | Parameter<unknown>>> = {
  settings: () => ({}),
  courier_settings: () => ({ warehouse_id: SOME_ID, sender_name: 'Test', sender_phone: '0312345678', sender_address: '1 Jalan Ujian', sender_postcode: '40000' }),
  courier_status_events: (id) => ({
    delivery_order_id: SOME_ID,
    courier_code: 'FAKE',
    tracking_no: `T${String(id)}`,
    status_code: 'PICKED_UP',
    occurred_at: '2026-12-23T00:00:00Z',
    received_at: '2026-12-23T00:00:00Z',
    source: 'WEBHOOK',
    raw: owner.json({}),
  }),
  courier_create_attempts: () => ({ delivery_order_id: SOME_ID, courier_code: 'FAKE', order_ref: 'REF-1', attempted_by: 42, outcome: 'OK' }),
  booking_jobs: () => ({ requested_by: 42, request: owner.json({}) }),
  parcel_turns: () => ({ delivery_order_id: SOME_ID, holder: SOME_ID, expires_at: '2026-12-23T00:00:00Z' }),
  courier_pushes: () => ({ courier_code: 'FAKE', order_ref: 'REF-1', tracking_no: 'T1', raw: owner.json({}) }),
  fee_checks: () => ({ delivery_order_id: SOME_ID }),
  pickup_reminders: () => ({ delivery_order_id: SOME_ID, bell_rang_at: '2026-12-23T00:00:00Z' }),
  courier_outages: () => ({ courier_code: 'FAKE', no_answer_since: '2026-12-23T00:00:00Z' }),
  manual_pickups: () => ({ delivery_order_id: SOME_ID, marked_by: 42, marked_at: '2026-12-23T00:00:00Z', reason: 'x' }),
  fake_courier_outages: () => ({ until: '2026-12-23T00:00:00Z' }),
  courier_scan_log: () => ({ delivery_order_id: SOME_ID, warehouse_id: SOME_ID, scanned_by: 42 }),
  tracking_links: (id) => ({ id: `${LINK_ID}${String(id)}`, so_doc_no: 'SO-1', code: `code-${String(id)}` }),
  tracking_link_sends: (id) => ({ tracking_link_id: `${LINK_ID}${String(id)}`, delivery_order_id: SOME_ID, whatsapp_phone: '0123456789', whatsapp_status: 'SENT' }),
  fake_courier_orders: (id) => ({ order_ref: 'REF-1', tracking_no: `FAKE${String(id)}`, recipient_postcode: '50000', weight_g: 1500, billed_weight_g: 1500, history: owner.json([]) }),
};

const sampleRow = (table: string, companyId: number) => ({ company_id: companyId, ...SAMPLES[table]?.(companyId) });

const companiesIn = (rows: readonly { company_id: unknown }[]) => rows.map(({ company_id: id }) => Number(id));

beforeEach(async () => {
  await owner`TRUNCATE scm.delivery_orders`;
  for (const companyId of [HOUZS, COMPANY_2990]) {
    await owner`INSERT INTO scm.delivery_orders ${owner({ company_id: companyId, do_number: `DO-${String(companyId)}`, debtor_name: 'Test Customer', status: 'DRAFT', delivery_type: 'POSTAGE' })}`;
  }
});

describe('delivery orders seen by tms_app (D13)', () => {
  it('shows only the DOs of the company that was set, also when the query forgets the company', async () => {
    expect(companiesIn(await forCompany(HOUZS, (tx) => tx<{ company_id: string }[]>`SELECT company_id FROM scm.delivery_orders`))).toEqual([HOUZS]);
    expect(companiesIn(await forCompany(COMPANY_2990, (tx) => tx<{ company_id: string }[]>`SELECT company_id FROM scm.delivery_orders`))).toEqual([COMPANY_2990]);
  });

  it('changes no DO of another company', async () => {
    const changed = await forCompany(HOUZS, (tx) => tx`UPDATE scm.delivery_orders SET courier_code = 'FAKE' WHERE do_number = 'DO-2'`);
    expect(changed.count).toBe(0);
    const own = await forCompany(HOUZS, (tx) => tx`UPDATE scm.delivery_orders SET courier_code = 'FAKE'`);
    expect(own.count).toBe(1);
  });

  it('cannot move a DO to another company, even if it could write the column', async () => {
    await owner`GRANT UPDATE (company_id) ON scm.delivery_orders TO tms_app`;
    try {
      await expect(forCompany(HOUZS, (tx) => tx`UPDATE scm.delivery_orders SET company_id = ${COMPANY_2990}`)).rejects.toMatchObject(REFUSED);
    } finally {
      await owner`REVOKE UPDATE (company_id) ON scm.delivery_orders FROM tms_app`;
    }
  });

  it('shows and changes nothing when no company was set', async () => {
    expect(await withoutCompany((tx) => tx<{ company_id: string }[]>`SELECT company_id FROM scm.delivery_orders`)).toHaveLength(0);
    expect((await withoutCompany((tx) => tx`UPDATE scm.delivery_orders SET courier_code = 'FAKE'`)).count).toBe(0);
  });

  it('forgets the company when the transaction ends, on the same connection', async () => {
    const [before] = await forCompany(HOUZS, (tx) => tx`SELECT pg_backend_pid() AS connection, (SELECT count(*)::int FROM scm.delivery_orders) AS seen`);
    const [after] = await tmsApp`SELECT pg_backend_pid() AS connection, (SELECT count(*)::int FROM scm.delivery_orders) AS seen, current_setting('tms.company_id', true) AS company`;
    expect(before).toMatchObject({ seen: 1 });
    expect(after).toEqual({ connection: before?.connection as unknown, seen: 0, company: '' });
  });
});

describe('tms tables seen by tms_app (D13)', () => {
  beforeEach(async () => {
    await owner`TRUNCATE ${owner(Object.keys(SAMPLES).map((table) => `tms.${table}`))}`;
    for (const table of Object.keys(SAMPLES)) {
      for (const companyId of [HOUZS, COMPANY_2990]) await owner`INSERT INTO ${owner(`tms.${table}`)} ${owner(sampleRow(table, companyId))}`;
    }
  });

  it('covers every table, and every table has row level security on', async () => {
    const tables = await owner`SELECT relname AS name, relrowsecurity AS secured FROM pg_class WHERE relnamespace = 'tms'::regnamespace AND relkind IN ('r', 'p') AND relname <> 'schema_migrations' ORDER BY 1`;
    expect(tables.map(({ name }) => name as string)).toEqual(Object.keys(SAMPLES).sort());
    expect(tables.filter(({ secured }) => secured !== true)).toEqual([]);
  });

  it.each(Object.keys(SAMPLES))('limits tms.%s to the company that was set', async (table) => {
    const name = `tms.${table}`;
    expect(companiesIn(await forCompany(HOUZS, (tx) => tx<{ company_id: string }[]>`SELECT company_id FROM ${tx(name)}`))).toEqual([HOUZS]);
    expect((await forCompany(HOUZS, (tx) => tx`UPDATE ${tx(name)} SET created_at = now()`)).count).toBe(1);
    await expect(forCompany(HOUZS, (tx) => tx`UPDATE ${tx(name)} SET company_id = ${COMPANY_2990}`)).rejects.toMatchObject(REFUSED);
    await expect(forCompany(HOUZS, (tx) => tx`INSERT INTO ${tx(name)} ${tx(sampleRow(table, COMPANY_2990))}`)).rejects.toMatchObject(REFUSED);
    expect((await forCompany(HOUZS, (tx) => tx`DELETE FROM ${tx(name)} WHERE company_id = ${COMPANY_2990}`)).count).toBe(0);
  });

  it.each(Object.keys(SAMPLES))('gives nothing of tms.%s when no company was set', async (table) => {
    const name = `tms.${table}`;
    expect(await withoutCompany((tx) => tx<{ company_id: string }[]>`SELECT company_id FROM ${tx(name)}`)).toHaveLength(0);
    expect((await withoutCompany((tx) => tx`UPDATE ${tx(name)} SET created_at = now()`)).count).toBe(0);
    expect((await withoutCompany((tx) => tx`DELETE FROM ${tx(name)}`)).count).toBe(0);
    await expect(withoutCompany((tx) => tx`INSERT INTO ${tx(name)} ${tx(sampleRow(table, HOUZS))}`)).rejects.toMatchObject(REFUSED);
  });

  it('lets a company add and delete its own rows', async () => {
    const kept = await forCompany(HOUZS, async (tx) => {
      await tx`DELETE FROM tms.settings`;
      return tx<{ company_id: string }[]>`INSERT INTO tms.settings (company_id) VALUES (${HOUZS}) RETURNING company_id`;
    });
    expect(companiesIn(kept)).toEqual([HOUZS]);
  });
});

describe('inCompany', () => {
  it('limits a query that forgets the company', async () => {
    const rows = await inCompany(HYPERDRIVE.connectionString, HOUZS, (db) => db.select({ company_id: deliveryOrders.companyId }).from(deliveryOrders).prepare('forgets_company').execute());
    expect(companiesIn(rows)).toEqual([HOUZS]);
  });

  it('sends every query as a prepared statement, because Hyperdrive can hang on others', async () => {
    const statements = await inCompany(HYPERDRIVE.connectionString, HOUZS, async (db) => {
      await findParcels(db, HOUZS, { search: 'x', statuses: [], page: 1 }, [SOME_ID]);
      return db.execute<{ statement: string }>(sql`SELECT statement FROM pg_prepared_statements ORDER BY prepare_time`);
    });
    const texts = statements.map(({ statement }) => statement);
    expect(texts).toHaveLength(3);
    expect(texts[0]).toContain("set_config('tms.company_id', $1, true)");
    expect(texts.slice(1).every((text) => text.includes('"scm"."delivery_orders"'))).toBe(true);
  });

  it('still counts the traffic of queries inside the transaction', async () => {
    const lines: Record<string, unknown>[] = [];
    setEgressLogger((line) => lines.push({ ...line }));
    try {
      await inCompany(HYPERDRIVE.connectionString, HOUZS, (db) => findParcels(db, HOUZS, { search: '', statuses: [], page: 1 }, []));
    } finally {
      setEgressLogger((line) => {
        console.log(line);
      });
    }
    expect(lines.filter(({ table }) => table === 'scm.delivery_orders')).toEqual([
      expect.objectContaining({ msg: 'pooler-bytes', rows: 1 }),
      expect.objectContaining({ msg: 'pooler-bytes', rows: 1 }),
    ]);
  });
});
