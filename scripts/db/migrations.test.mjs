import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, describe, it } from 'node:test';
import postgres from 'postgres';
import { readMigrations, reversalSql, runMigrations } from '../lib/run-migrations.mjs';

const url = process.env.TEST_DATABASE_URL;
if (url === undefined || new URL(url).hostname !== '127.0.0.1') throw new Error('Run this through npm run test:db. It only runs on its own local database.');

const MIGRATIONS = readMigrations('migrations');
const ERP_STAND_IN = readFileSync('scripts/db/erp-stand-in.sql', 'utf8');

const NO_PERMISSION = { code: '42501' };
const DUPLICATE = { code: '23505' };
const CHECK_FAILED = { code: '23514' };

const HOUZS = 1;
const USER = 42;
const WAREHOUSE = '8a2b4c6d-0000-4000-8000-000000000003';

const sql = postgres(url, { max: 4, prepare: false, onnotice: () => undefined });

async function emptyDatabase() {
  await sql.unsafe('DROP SCHEMA IF EXISTS tms CASCADE; DROP SCHEMA IF EXISTS scm CASCADE; DROP ROLE IF EXISTS tms_app;');
  await sql.unsafe(ERP_STAND_IN);
}

const erpShape = async () => ({
  columns: await sql`SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'scm' ORDER BY 1, 2`,
  constraints: await sql`SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE connamespace = 'scm'::regnamespace ORDER BY 1`,
  indexes: await sql`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'scm' ORDER BY 1`,
  policies: await sql`SELECT policyname FROM pg_policies WHERE schemaname = 'scm' ORDER BY 1`,
  rights: await sql`SELECT relname, relacl::text, relrowsecurity FROM pg_class WHERE relnamespace = 'scm'::regnamespace AND relkind = 'r' ORDER BY 1`,
});

const tmsObjects = () => sql`
  SELECT relname AS name FROM pg_class WHERE relnamespace = 'tms'::regnamespace AND relkind = 'r' AND relname <> 'schema_migrations'
  UNION ALL SELECT typname FROM pg_type WHERE typnamespace = 'tms'::regnamespace AND typtype = 'e'
  UNION ALL SELECT rolname FROM pg_roles WHERE rolname = 'tms_app' ORDER BY 1`;

const asTmsApp = (work) =>
  sql.begin(async (tx) => {
    await tx`SET LOCAL ROLE tms_app`;
    return work(tx);
  });

async function addDeliveryOrder(doNumber, deliveryType) {
  const [row] = await sql`
    INSERT INTO scm.delivery_orders (company_id, do_number, debtor_name, status, delivery_type)
    VALUES (${HOUZS}, ${doNumber}, 'Test Customer', 'DRAFT', ${deliveryType}) RETURNING id`;
  return row.id;
}

after(() => sql.end());

describe('running the migrations', () => {
  beforeEach(emptyDatabase);

  it('runs each file once, in name order, and does nothing the second time', async () => {
    const names = MIGRATIONS.map(({ name }) => name);
    assert.ok(names.length >= 4);
    assert.deepEqual(await runMigrations(sql, MIGRATIONS), names);
    assert.deepEqual(await runMigrations(sql, MIGRATIONS), []);
  });

  it('runs each file once when two runs start together', async () => {
    const [one, two] = await Promise.all([runMigrations(sql, MIGRATIONS), runMigrations(sql, MIGRATIONS)]);
    assert.deepEqual([...one, ...two].sort(), MIGRATIONS.map(({ name }) => name));
  });

  it('refuses a file that was changed after it ran', async () => {
    await runMigrations(sql, MIGRATIONS);
    const [first, ...rest] = MIGRATIONS;
    await assert.rejects(runMigrations(sql, [{ ...first, text: `${first.text}\nSELECT 1;` }, ...rest]), /was changed after it ran/);
  });

  it('keeps nothing from a file that fails halfway, and can run it again', async () => {
    const broken = { name: '20990101T0000_broken.sql', text: 'CREATE TABLE tms.half_done (id int); SELECT 1 / 0;' };
    await assert.rejects(runMigrations(sql, [broken]), { code: '22012' });
    assert.deepEqual(await runMigrations(sql, [{ ...broken, text: 'CREATE TABLE tms.half_done (id int);' }]), [broken.name]);
  });

  it('only adds courier_ columns, checks, indexes and policies to the ERP schema (D2)', async () => {
    const before = await erpShape();
    await runMigrations(sql, MIGRATIONS);
    const now = await erpShape();
    const isOurs = { columns: 'column_name', constraints: 'conname', indexes: 'indexname', policies: 'policyname' };
    for (const [part, nameField] of Object.entries(isOurs)) {
      assert.deepEqual(now[part].filter((row) => !row[nameField].startsWith('courier_')), [...before[part]], part);
    }
    assert.ok(now.columns.filter(({ column_name: name, is_nullable: nullable }) => name.startsWith('courier_') && nullable === 'NO').length === 0);
  });

  it('can be reversed, newest first, back to the database the ERP had', async () => {
    const before = await erpShape();
    await runMigrations(sql, MIGRATIONS);
    for (const { text } of MIGRATIONS.toReversed()) await sql.unsafe(reversalSql(text));
    const now = await erpShape();
    const withoutOwnerRights = ({ rights, ...rest }) => ({ ...rest, rights: rights.map(({ relname, relrowsecurity }) => ({ relname, relrowsecurity })) });
    assert.deepEqual(withoutOwnerRights(now), withoutOwnerRights(before));
    assert.deepEqual([...(await tmsObjects())], []);
  });
});

describe('what the tms_app login can do (D13)', () => {
  let postage;
  let lorry;

  before(async () => {
    await emptyDatabase();
    await runMigrations(sql, MIGRATIONS);
    postage = await addDeliveryOrder('DO-POSTAGE', 'POSTAGE');
    lorry = await addDeliveryOrder('DO-LORRY', 'LORRY');
  });

  it('has no password, so nobody can sign in until the owner sets one', async () => {
    const [role] = await sql`SELECT rolpassword, rolsuper, rolbypassrls, rolcreaterole FROM pg_authid WHERE rolname = 'tms_app'`;
    assert.deepEqual({ ...role }, { rolpassword: null, rolsuper: false, rolbypassrls: false, rolcreaterole: false });
  });

  it('sees postage DOs and no lorry DO', async () => {
    const rows = await asTmsApp((tx) => tx`SELECT id FROM scm.delivery_orders`);
    assert.deepEqual(rows.map(({ id }) => id), [postage]);
  });

  it('writes the courier columns of a postage DO, and not of a lorry DO', async () => {
    const book = (id) => asTmsApp((tx) => tx`UPDATE scm.delivery_orders SET courier_code = 'FAKE', courier_status = 'BOOKED' WHERE id = ${id} RETURNING id`);
    assert.equal((await book(postage)).length, 1);
    assert.equal((await book(lorry)).length, 0);
  });

  it('can read and write every courier column', async () => {
    const missing = await sql`
      SELECT column_name FROM information_schema.columns WHERE table_schema = 'scm' AND table_name = 'delivery_orders' AND column_name LIKE 'courier\\_%'
        AND NOT (has_column_privilege('tms_app', 'scm.delivery_orders', column_name, 'SELECT') AND has_column_privilege('tms_app', 'scm.delivery_orders', column_name, 'UPDATE'))`;
    assert.deepEqual([...missing], []);
  });

  it('cannot change any ERP column', async () => {
    const allowed = await sql`
      SELECT column_name FROM information_schema.columns WHERE table_schema = 'scm' AND table_name = 'delivery_orders' AND column_name NOT LIKE 'courier\\_%'
        AND has_column_privilege('tms_app', 'scm.delivery_orders', column_name, 'UPDATE')`;
    assert.deepEqual([...allowed], []);
    await assert.rejects(asTmsApp((tx) => tx`UPDATE scm.delivery_orders SET status = 'DELIVERED' WHERE id = ${postage}`), NO_PERMISSION);
  });

  it('cannot read money or notes, add or delete a DO, or open another ERP table', async () => {
    await assert.rejects(asTmsApp((tx) => tx`SELECT local_total_sen FROM scm.delivery_orders`), NO_PERMISSION);
    await assert.rejects(asTmsApp((tx) => tx`SELECT notes FROM scm.delivery_orders`), NO_PERMISSION);
    await assert.rejects(asTmsApp((tx) => tx`INSERT INTO scm.delivery_orders (courier_code) VALUES ('FAKE')`), NO_PERMISSION);
    await assert.rejects(asTmsApp((tx) => tx`DELETE FROM scm.delivery_orders`), NO_PERMISSION);
    await assert.rejects(asTmsApp((tx) => tx`SELECT * FROM scm.mfg_sales_orders`), NO_PERMISSION);
  });

  it('can use every tms table except the migration history', async () => {
    const tables = await sql`
      SELECT relname AS name, has_table_privilege('tms_app', oid, 'SELECT') AND has_table_privilege('tms_app', oid, 'INSERT')
        AND has_table_privilege('tms_app', oid, 'UPDATE') AND has_table_privilege('tms_app', oid, 'DELETE') AS usable
      FROM pg_class WHERE relnamespace = 'tms'::regnamespace AND relkind = 'r'`;
    assert.deepEqual(tables.filter(({ usable }) => !usable).map(({ name }) => name), ['schema_migrations']);
  });
});

describe('what the tables refuse', () => {
  let first;
  let second;

  beforeEach(async () => {
    await emptyDatabase();
    await runMigrations(sql, MIGRATIONS);
    first = await addDeliveryOrder('DO-1', 'POSTAGE');
    second = await addDeliveryOrder('DO-2', 'POSTAGE');
  });

  it('two DOs with the same tracking number at one courier', async () => {
    const setTracking = (id, courier) => sql`UPDATE scm.delivery_orders SET courier_code = ${courier}, courier_tracking_no = 'T1' WHERE id = ${id}`;
    await setTracking(first, 'FAKE');
    await assert.rejects(setTracking(second, 'FAKE'), DUPLICATE);
    await setTracking(second, 'SPX');
  });

  it('two DOs with the same order ref, and a ref over 31 characters', async () => {
    const setRef = (id, ref) => sql`UPDATE scm.delivery_orders SET courier_order_ref = ${ref} WHERE id = ${id}`;
    await setRef(first, 'R'.repeat(31));
    await assert.rejects(setRef(second, 'R'.repeat(31)), DUPLICATE);
    await assert.rejects(setRef(second, 'R'.repeat(32)), CHECK_FAILED);
  });

  it('the same status of a parcel twice, whichever way it arrived (D4)', async () => {
    const receive = (source) => sql`
      INSERT INTO tms.courier_status_events (company_id, delivery_order_id, courier_code, tracking_no, status_code, occurred_at, received_at, source, raw)
      VALUES (${HOUZS}, ${first}, 'FAKE', 'T1', 'PICKED_UP', now(), now(), ${source}, '{}')`;
    await receive('WEBHOOK');
    await assert.rejects(receive('HOURLY_CHECK'), DUPLICATE);
  });

  it('a second working tracking link for an SO, until the first is revoked (D21)', async () => {
    const link = (code) => sql`INSERT INTO tms.tracking_links (company_id, so_doc_no, code) VALUES (${HOUZS}, 'SO-1', ${code})`;
    await link('a');
    await assert.rejects(link('b'), DUPLICATE);
    await sql`UPDATE tms.tracking_links SET revoked_at = now() WHERE code = 'a'`;
    await link('b');
  });

  it('a status check more often than the 15-minute cron, and fills in the agreed defaults (D16, D19)', async () => {
    await assert.rejects(sql`INSERT INTO tms.settings (company_id, status_check_minutes) VALUES (${HOUZS}, 14)`, CHECK_FAILED);
    const [row] = await sql`INSERT INTO tms.settings (company_id) VALUES (${HOUZS}) RETURNING status_check_minutes, keep_sent_contacts_months, keep_failed_requests_days`;
    assert.deepEqual({ ...row }, { status_check_minutes: 60, keep_sent_contacts_months: 12, keep_failed_requests_days: 90 });
  });

  it('nothing when a create attempt is not sure (D24)', async () => {
    const [row] = await sql`
      INSERT INTO tms.courier_create_attempts (company_id, delivery_order_id, courier_code, order_ref, attempted_by, outcome, request)
      VALUES (${HOUZS}, ${first}, 'FAKE', 'REF-1', ${USER}, 'NOT_SURE', ${sql.json({ weightG: 1500 })}) RETURNING outcome, request`;
    assert.deepEqual({ ...row }, { outcome: 'NOT_SURE', request: { weightG: 1500 } });
  });

  it('a second fake order with the same ref, and lets a cancel write only if the history is unchanged (D24)', async () => {
    const history = [{ statusCode: 'PENDING_PICKUP' }];
    const add = (trackingNo) => sql`
      INSERT INTO tms.fake_courier_orders (company_id, order_ref, tracking_no, recipient_postcode, weight_g, billed_weight_g, history)
      VALUES (${HOUZS}, 'REF-1', ${trackingNo}, '50000', 1500, 1500, ${sql.json(history)})`;
    const cancelIfSeen = (seen) => sql`
      UPDATE tms.fake_courier_orders SET history = history || ${sql.json([{ statusCode: 'CANCELLED' }])} WHERE order_ref = 'REF-1' AND jsonb_array_length(history) = ${seen}`;
    await add('FAKE1');
    await assert.rejects(add('FAKE2'), DUPLICATE);
    assert.equal((await cancelIfSeen(1)).count, 1);
    assert.equal((await cancelIfSeen(1)).count, 0);
  });

  it('two sender settings for one warehouse', async () => {
    const save = () => sql`
      INSERT INTO tms.courier_settings (company_id, warehouse_id, sender_name, sender_phone, sender_address, sender_postcode)
      VALUES (${HOUZS}, ${WAREHOUSE}, 'Test', '0312345678', '1 Jalan Ujian', '40000')`;
    await save();
    await assert.rejects(save(), DUPLICATE);
  });
});
