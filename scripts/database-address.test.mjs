import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { describe, it } from 'node:test';
import { databaseOptions, isPoolerOf, testDatabaseOptions } from './lib/database-address.mjs';

const SSL_REQUEST = 80_877_103;
const NOT_VALID = 'MIGRATION_DATABASE_URL is not valid. Special characters in the password must be percent-encoded.\n';

function startScript(args, addresses) {
  const env = { ...process.env, ...addresses };
  delete env.NODE_TEST_CONTEXT;
  return spawn(process.execPath, args, { env, timeout: 15_000 });
}

async function runScript(args, addresses) {
  const child = startScript(args, addresses);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const [exitCode] = await once(child, 'close');
  return { exitCode, stdout, stderr };
}

async function listen(host) {
  const server = createServer((socket) => socket.on('error', () => undefined));
  server.listen(0, host);
  await once(server, 'listening');
  return server;
}

async function firstPacket(server) {
  const [socket] = await once(server, 'connection');
  const [packet] = await once(socket, 'data');
  socket.destroy();
  return packet;
}

const NOT_SET = 'Set MIGRATION_DATABASE_URL to the address of the database to change.\n';
const SCRIPTS = [['scripts/migrate.mjs'], ['scripts/reverse-migration.mjs', '20261222T1700_courier_enums.sql']];

for (const script of SCRIPTS) {
  describe(`${script[0]} with an address it cannot read`, () => {
    const passwords = ['first#second', 'first/second', 'first?second', 'pa%ss-second', '12#second', '12/second', '12?second', 'first@db/second', 'first@b,second'];
    for (const password of passwords) {
      it(`prints one fixed message for a password like ${password}`, async () => {
        const result = await runScript(script, { MIGRATION_DATABASE_URL: `postgres://owner:${password}@127.0.0.1:1/postgres` });
        assert.deepEqual(result, { exitCode: 1, stdout: '', stderr: NOT_VALID });
      });
    }
  });

  describe(`${script[0]} without an address`, () => {
    for (const [state, address] of [['missing', undefined], ['empty', '']]) {
      it(`says to set it when it is ${state}`, async () => {
        assert.deepEqual(await runScript(script, { MIGRATION_DATABASE_URL: address }), { exitCode: 1, stdout: '', stderr: NOT_SET });
      });
    }
  });

  describe(`${script[0]} and encryption`, () => {
    it('asks for TLS first on a host that is not loopback by name, even with sslmode=disable', async () => {
      const server = await listen('127.0.0.2');
      const child = startScript(script, { MIGRATION_DATABASE_URL: `postgres://owner:secret@127.0.0.2:${server.address().port}/postgres?sslmode=disable` });
      try {
        assert.equal((await firstPacket(server)).readInt32BE(4), SSL_REQUEST);
      } finally {
        child.kill();
        server.close();
      }
    });
  });
}

describe('the TLS rule', () => {
  const sslFor = (host, query = '') => databaseOptions(`postgres://owner:secret@${host}:5432/postgres${query}`)?.ssl;

  it('requires TLS for a remote host, whatever sslmode says', () => {
    assert.equal(sslFor('db.example.com'), 'require');
    assert.equal(sslFor('db.example.com', '?sslmode=disable'), 'require');
    assert.equal(sslFor('db.example.com', '?ssl=false'), 'require');
  });

  it('requires TLS for a host that only looks like loopback', () => {
    for (const host of ['127.0.0.1.example.com', 'localhost.example.com', '127.0.0.2', '0.0.0.0']) assert.equal(sslFor(host), 'require', host);
  });

  it('does not use TLS for loopback', () => {
    assert.equal(sslFor('127.0.0.1'), false);
    assert.equal(sslFor('localhost'), false);
  });
});

describe('reading an address', () => {
  it('decodes the user name, password and database name', () => {
    assert.deepEqual(databaseOptions('postgresql://owner.ref:p%40%23%2F%3F%25@db.example.com/my%20db'), {
      host: 'db.example.com',
      port: 5432,
      username: 'owner.ref',
      password: 'p@#/?%',
      database: 'my db',
      ssl: 'require',
    });
  });

  it('refuses an address with a missing part or several hosts', () => {
    for (const address of ['', 'nonsense', 'https://u:p@h/db', 'postgres://h/db', 'postgres://u@h/db', 'postgres://u:p@/db', 'postgres://u:p@h', 'postgres://u:p@a,b/db']) {
      assert.equal(databaseOptions(address), null, address);
    }
  });
});

describe('the guard of the database tests', () => {
  it('accepts only the test database on 127.0.0.1', () => {
    assert.equal(testDatabaseOptions('postgres://u:p@127.0.0.1:5000/houzs_tms_test').database, 'houzs_tms_test');
    const refused = [
      undefined,
      '',
      'postgres://u:p@127.0.0.1:5000/postgres',
      'postgres://u:p@127.0.0.1:5000/houzs_tms_test2',
      'postgres://u:p@localhost:5000/houzs_tms_test',
      'postgres://u:p@db.example.com:5000/houzs_tms_test',
      'postgres://u:p@127.0.0.1.example.com:5000/houzs_tms_test',
    ];
    for (const address of refused) assert.throws(() => testDatabaseOptions(address), /Run this through npm run test:db/, address);
  });

  it('stops the tests before they connect, and ignores the TEST_DATABASE_URL of the ERP', async () => {
    const server = await listen('127.0.0.1');
    let connections = 0;
    server.on('connection', (socket) => {
      connections += 1;
      socket.destroy();
    });
    const erp = `postgres://postgres:secret@127.0.0.1:${server.address().port}/postgres`;
    for (const own of ['', erp]) {
      const { exitCode } = await runScript(['scripts/db/migrations.test.mjs'], { TEST_DATABASE_URL: erp, TMS_TEST_DATABASE_URL: own });
      assert.equal(exitCode, 1);
    }
    server.close();
    assert.equal(connections, 0);
  });
});

describe('the staging deploy only changes the staging database (D22)', () => {
  const STAGING = 'stagingproject';
  const pooler = 'aws-1-ap-southeast-1.pooler.supabase.com';
  const stagingAddress = `postgres://postgres.${STAGING}:secret@${pooler}:5432/postgres`;
  const refused = {
    'production with the staging project after the ?': `postgres://postgres.production:secret@${pooler}:5432/postgres?application_name=${STAGING}`,
    'production with the staging project in the password': `postgres://postgres.production:${STAGING}@${pooler}:5432/postgres`,
    'production with the staging project as the database name': `postgres://postgres.production:secret@${pooler}:5432/${STAGING}`,
    'a project whose name only starts the same': `postgres://postgres.${STAGING}2:secret@${pooler}:5432/postgres`,
    'the direct address, which GitHub cannot reach': `postgres://postgres:secret@db.${STAGING}.supabase.co:5432/postgres`,
    'another host': `postgres://postgres.${STAGING}:secret@pooler.supabase.com.example.com:5432/postgres`,
    'no address': '',
  };

  it('accepts the pooler of the staging project, in both modes', () => {
    assert.equal(isPoolerOf(stagingAddress, STAGING), true);
    assert.equal(isPoolerOf(stagingAddress.replace(':5432', ':6543'), STAGING), true);
  });

  for (const [name, address] of Object.entries(refused)) {
    it(`refuses ${name}`, () => {
      assert.equal(isPoolerOf(address, STAGING), false);
    });
  }

  it('refuses everything while no project is named', () => {
    assert.equal(isPoolerOf(`postgres://postgres:secret@${pooler}:5432/postgres`, ''), false);
  });

  it('stops the workflow before the migrations, and never prints the address', async () => {
    const check = (address) => runScript(['scripts/check-staging-database.mjs'], { MIGRATION_DATABASE_URL: address, STAGING_DATABASE_PROJECT: STAGING });
    const [good, bad] = await Promise.all([check(stagingAddress), check(refused['production with the staging project after the ?'])]);
    assert.equal(good.exitCode, 0);
    assert.equal(bad.exitCode, 1);
    assert.match(bad.stderr, /Nothing was changed/);
    assert.doesNotMatch(good.stdout + good.stderr + bad.stdout + bad.stderr, /secret|production/);

    const workflow = readFileSync('.github/workflows/deploy-staging.yml', 'utf8');
    const checked = workflow.indexOf('run: node scripts/check-staging-database.mjs');
    assert.ok(checked > 0 && checked < workflow.indexOf('run: npm run migrate'));
    const deploys = workflow.match(/wrangler deploy.*/g);
    assert.ok(deploys.length > 0 && deploys.every((line) => line.includes('--env staging')));
  });

  it('starts by itself on every merge to the staging branch, never on main or another branch, and one at a time', () => {
    const workflow = readFileSync('.github/workflows/deploy-staging.yml', 'utf8').replaceAll('\r\n', '\n');
    assert.match(workflow, /^on:\n {2}push:\n {4}branches: \[staging\]\n {2}workflow_dispatch:\n\n/m);
    assert.match(workflow, /^ {4}if: github\.ref == 'refs\/heads\/staging'$/m);
    assert.match(workflow, /^ {2}cancel-in-progress: false$/m);
  });

  it('changes nothing until every CI check has passed on the same commit', () => {
    const [deploy, ci] = ['deploy-staging', 'ci'].map((name) => readFileSync(`.github/workflows/${name}.yml`, 'utf8').replaceAll('\r\n', '\n'));
    assert.match(deploy, /^ {2}ci:\n {4}uses: \.\/\.github\/workflows\/ci\.yml\n/m);
    assert.match(deploy, /^ {2}deploy:\n {4}needs: ci\n/m);
    assert.doesNotMatch(deploy, /always\(\)|failure\(\)|cancelled\(\)|continue-on-error/);
    assert.match(ci, /^on:\n {2}pull_request:\n {2}push:\n {4}branches: \[main\]\n {2}workflow_call:\n\n/m);
    assert.doesNotMatch(ci, /continue-on-error/);
  });
});
