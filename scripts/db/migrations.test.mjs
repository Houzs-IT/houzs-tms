import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, beforeEach, describe, it } from 'node:test';
import postgres from 'postgres';
import { testDatabaseOptions } from '../lib/database-address.mjs';
import { onMigrationDatabase } from '../lib/migration-database.mjs';
import { readMigrations, reverseNewestMigration, runMigrations } from '../lib/run-migrations.mjs';
import { resetToErpOnly } from '../lib/test-database.mjs';

const options = testDatabaseOptions(process.env.TMS_TEST_DATABASE_URL);

const MIGRATIONS = readMigrations('migrations');

const NO_PERMISSION = { code: '42501' };
const DUPLICATE = { code: '23505' };
const CHECK_FAILED = { code: '23514' };

const HOUZS = 1;
const USER = 42;
const WAREHOUSE = '8a2b4c6d-0000-4000-8000-000000000003';

const sql = postgres({ ...options, max: 4, prepare: false, onnotice: () => undefined });

const emptyDatabase = () => resetToErpOnly(sql);

const erpShape = async () => ({
  columns: await sql`SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'scm' ORDER BY 1, 2`,
  constraints: await sql`SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE connamespace = 'scm'::regnamespace ORDER BY 1`,
  indexes: await sql`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'scm' ORDER BY 1`,
  policies: await sql`SELECT policyname, cmd, roles::text, qual, with_check FROM pg_policies WHERE schemaname = 'scm' ORDER BY 1`,
  rights: await sql`SELECT relname, coalesce(relacl, acldefault('r', relowner))::text AS rights, relrowsecurity FROM pg_class WHERE relnamespace = 'scm'::regnamespace AND relkind = 'r' ORDER BY 1`,
  columnRights: await sql`SELECT attrelid::regclass::text AS table_name, attname, attacl::text FROM pg_attribute WHERE attrelid = 'scm.delivery_orders'::regclass AND attnum > 0 AND NOT attisdropped AND attacl <> '{}' ORDER BY 2`,
});

const tmsObjects = () => sql`
  SELECT relname AS name FROM pg_class WHERE relnamespace = 'tms'::regnamespace AND relkind = 'r' AND relname <> 'schema_migrations'
  UNION ALL SELECT typname FROM pg_type WHERE typnamespace = 'tms'::regnamespace AND typtype = 'e'
  UNION ALL SELECT rolname FROM pg_roles WHERE rolname = 'tms_app' ORDER BY 1`;

const tmsProtection = async () => ({
  tables: await sql`SELECT relname, relrowsecurity FROM pg_class WHERE relnamespace = 'tms'::regnamespace AND relkind = 'r' ORDER BY 1`,
  policies: await sql`SELECT tablename, policyname, cmd, roles::text, qual, with_check FROM pg_policies WHERE schemaname = 'tms' ORDER BY 1, 2`,
});

const asTmsApp = (work) =>
  sql.begin(async (tx) => {
    await tx`SET LOCAL ROLE tms_app`;
    await tx`SELECT set_config('tms.company_id', ${String(HOUZS)}, true)`;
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
    for (const { name } of MIGRATIONS.toReversed()) await reverseNewestMigration(sql, MIGRATIONS, name);
    assert.deepEqual(await erpShape(), before);
    assert.deepEqual([...(await tmsObjects())], []);
  });
});

describe('the connection both commands use (D20)', () => {
  it('keeps no prepared statement, so a pooler can move the next transaction to another connection', async () => {
    process.env.MIGRATION_DATABASE_URL = process.env.TMS_TEST_DATABASE_URL;
    let answer;
    let left;
    try {
      await onMigrationDatabase(async (migrationSql) => {
        [answer] = await migrationSql`SELECT ${'asked'}::text AS text`;
        left = await migrationSql.unsafe('SELECT statement FROM pg_prepared_statements');
      });
    } finally {
      delete process.env.MIGRATION_DATABASE_URL;
    }
    assert.equal(answer.text, 'asked');
    assert.deepEqual([...left], []);
  });
});

describe('reversing a migration', () => {
  const names = MIGRATIONS.map(({ name }) => name);
  const newest = names.at(-1);
  const history = async () => (await sql`SELECT name FROM tms.schema_migrations ORDER BY name`).map(({ name }) => name);
  const database = async () => ({ erp: await erpShape(), tms: [...(await tmsObjects())], history: await history() });

  beforeEach(async () => {
    await emptyDatabase();
    await runMigrations(sql, MIGRATIONS);
  });

  async function changesNothing(attempt, expected) {
    const before = await database();
    await assert.rejects(attempt(), expected);
    assert.deepEqual(await database(), before);
  }

  it('lets all of them run again after they were reversed one by one', async () => {
    const before = await database();
    for (const name of names.toReversed()) await reverseNewestMigration(sql, MIGRATIONS, name);
    assert.deepEqual(await history(), []);
    assert.deepEqual(await runMigrations(sql, MIGRATIONS), names);
    assert.deepEqual(await database(), before);
  });

  it('gives back the rights from before the company limit, and can add the limit again (D13)', async () => {
    const position = names.findIndex((name) => name.endsWith('_company_limit.sql'));
    const [limit, later] = [names[position], names.slice(position + 1)];
    assert.ok(limit);
    const protection = async () => ({ erp: await erpShape(), tms: await tmsProtection() });
    await emptyDatabase();
    await runMigrations(sql, MIGRATIONS.slice(0, position));
    const before = await protection();
    await runMigrations(sql, MIGRATIONS.slice(0, position + 1));
    const limited = await protection();
    assert.notDeepEqual(limited, before);
    await runMigrations(sql, MIGRATIONS);
    for (const name of [...later.toReversed(), limit]) await reverseNewestMigration(sql, MIGRATIONS, name);
    assert.deepEqual(await protection(), before);
    await runMigrations(sql, MIGRATIONS.slice(0, position + 1));
    assert.deepEqual(await protection(), limited);
  });

  it('lets a corrected file run', async () => {
    await reverseNewestMigration(sql, MIGRATIONS, newest);
    const corrected = MIGRATIONS.map(({ name, text }) => ({ name, text: name === newest ? `${text}\nSELECT 1;` : text }));
    assert.deepEqual(await runMigrations(sql, corrected), [newest]);
  });

  it('changes nothing for a name that is not the newest, and says which one is', async () => {
    for (const wrong of [names[0], 'nonsense.sql', undefined]) {
      await changesNothing(() => reverseNewestMigration(sql, MIGRATIONS, wrong), new RegExp(`newest migration that has run is ${newest}`));
    }
  });

  it('takes the one that ran last as the newest, not the one with the last name', async () => {
    const late = { name: '20200101T0000_merged_late.sql', text: '-- REVERSAL:\n--   DROP TABLE tms.merged_late;\nCREATE TABLE tms.merged_late (id int);' };
    const all = [late, ...MIGRATIONS];
    assert.deepEqual(await runMigrations(sql, all), [late.name]);
    await changesNothing(() => reverseNewestMigration(sql, all, newest), new RegExp(late.name));
    await reverseNewestMigration(sql, all, late.name);
    assert.deepEqual(await history(), names);
  });

  it('changes nothing when the reversal fails halfway', async () => {
    const broken = { name: '20990101T0000_broken.sql', text: '-- REVERSAL:\n--   DROP TABLE tms.broken;\n--   SELECT 1 / 0;\nCREATE TABLE tms.broken (id int);' };
    const all = [...MIGRATIONS, broken];
    await runMigrations(sql, all);
    await changesNothing(() => reverseNewestMigration(sql, all, broken.name), { code: '22012' });
  });

  it('refuses a file marked IRREVERSIBLE, and one with an empty reversal', async () => {
    for (const note of ['-- IRREVERSIBLE - rows are rewritten', '-- IRREVERSIBLE - rows are rewritten\n-- REVERSAL:\n--   SELECT 1;', '-- REVERSAL:']) {
      await emptyDatabase();
      const file = { name: '20990101T0000_one_way.sql', text: `${note}\nCREATE TABLE tms.one_way (id int);` };
      await runMigrations(sql, [file]);
      await changesNothing(() => reverseNewestMigration(sql, [file], file.name), /cannot be reversed/);
    }
  });

  it('refuses a file that was changed after it ran, or that is gone', async () => {
    const changed = MIGRATIONS.map(({ name, text }) => ({ name, text: `${text}\nSELECT 1;` }));
    await changesNothing(() => reverseNewestMigration(sql, changed, newest), /was changed after it ran/);
    await changesNothing(() => reverseNewestMigration(sql, MIGRATIONS.slice(0, -1), newest), /is not in the migrations folder/);
  });

  it('says so when no migration has run', async () => {
    await emptyDatabase();
    await assert.rejects(reverseNewestMigration(sql, MIGRATIONS, newest), /No migration has run/);
  });

  it('works from the command line', () => {
    const reverse = (...args) =>
      spawnSync(process.execPath, ['scripts/reverse-migration.mjs', ...args], { encoding: 'utf8', timeout: 15_000, env: { ...process.env, MIGRATION_DATABASE_URL: process.env.TMS_TEST_DATABASE_URL } });
    const refused = reverse(names[0]);
    assert.equal(refused.status, 1);
    assert.equal(refused.stderr, `Nothing was changed. The newest migration that has run is ${newest}.\n`);
    const done = reverse(newest);
    assert.deepEqual([done.status, done.stdout], [0, `Reversed ${newest}\n`]);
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

  it('the same status of a parcel at the same time twice, whichever way it arrived (D4)', async () => {
    const receive = (source, occurredAt) => sql`
      INSERT INTO tms.courier_status_events (company_id, delivery_order_id, courier_code, tracking_no, status_code, occurred_at, received_at, source, raw)
      VALUES (${HOUZS}, ${first}, 'FAKE', 'T1', 'ON_HOLD', ${occurredAt}, now(), ${source}, '{}')`;
    await receive('WEBHOOK', '2026-12-26T01:00:00Z');
    await assert.rejects(receive('HOURLY_CHECK', '2026-12-26T01:00:00Z'), DUPLICATE);
    await receive('HOURLY_CHECK', '2026-12-28T01:00:00Z');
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

  it('a time to keep trying a booking under 30 minutes or over a day, and starts at an hour (D19)', async () => {
    for (const minutes of [29, 1441]) await assert.rejects(sql`INSERT INTO tms.settings (company_id, booking_retry_minutes) VALUES (${HOUZS}, ${minutes})`, CHECK_FAILED);
    const [row] = await sql`INSERT INTO tms.settings (company_id) VALUES (${HOUZS}) RETURNING booking_retry_minutes`;
    assert.equal(row.booking_retry_minutes, 60);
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
