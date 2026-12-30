import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { unstable_readConfig } from 'wrangler';

const configOf = (env) => unstable_readConfig({ config: 'wrangler.jsonc', env }, { hideWarnings: true });

describe('the way to the ERP (D12)', () => {
  it('on staging goes to the staging ERP, to the entrypoint that serves only the TMS, and needs the key', () => {
    const { services, secrets } = configOf('staging');
    assert.deepEqual(services.filter(({ binding }) => binding === 'HOUZS_ERP'), [{ binding: 'HOUZS_ERP', service: 'autocount-sync-api-staging', entrypoint: 'TmsInternalEntrypoint' }]);
    assert.deepEqual(secrets.required, ['SESSION_SIGNING_KEY', 'TMS_SERVICE_TOKEN']);
  });

  it('is not there on production until the ERP side is on its main', () => {
    const { services, secrets } = configOf(undefined);
    assert.deepEqual(services ?? [], []);
    assert.deepEqual(secrets.required, ['SESSION_SIGNING_KEY']);
  });
});

describe('the check right after a staging deploy (D19)', () => {
  const steps = readFileSync('.github/workflows/deploy-staging.yml', 'utf8').split(/^ {6}- /m);

  it('is the last step, after the new Worker has answered, and sends the message that the Worker knows', () => {
    const last = steps.at(-1);
    assert.match(last, /queues\/\$STAGING_STATUS_QUEUE\/messages/);
    assert.deepEqual(JSON.parse(/--data '([^']+)'/.exec(last)[1]), { body: { isDeployed: true }, content_type: 'json' });
    assert.match(steps.at(-2), /STAGING_HEALTH_URL/);
  });
});

describe('the database (D13, D22)', () => {
  it('on staging is reached over the TMS\'s own Hyperdrive config', () => {
    assert.deepEqual(configOf('staging').hyperdrive, [{ binding: 'HYPERDRIVE', id: 'c16c3fe66946441abbfea1218d1a55c6' }]);
  });

  it('is not there on production yet', () => {
    assert.deepEqual(configOf(undefined).hyperdrive, []);
  });
});

for (const [name, env] of [['production', undefined], ['staging', 'staging']]) {
  const { triggers, vars, queues } = configOf(env);

  describe(`the queues on ${name} (D24)`, () => {
    it('are the bookings and the courier messages, and what is put in is also taken out', () => {
      const suffix = env === undefined ? '' : `-${env}`;
      assert.deepEqual(queues.producers.map(({ binding, queue }) => [binding, queue]), [['BOOKING_QUEUE', `houzs-tms-booking${suffix}`], ['STATUS_QUEUE', `houzs-tms-status${suffix}`]]);
      assert.deepEqual(queues.consumers.map(({ queue }) => queue), queues.producers.map(({ queue }) => queue));
    });
  });

  describe(`the timed check on ${name} (D19)`, () => {
    it('runs every 15 minutes', () => {
      assert.deepEqual(triggers.crons, ['*/15 * * * *']);
    });

    it('covers every company that has a courier switched on', () => {
      const checked = vars.COMPANIES.map(({ code }) => code);
      const withCourier = Object.entries(vars.ACTIVE_COURIERS).flatMap(([code, couriers]) => (couriers.length > 0 ? [code] : []));
      assert.deepEqual(withCourier.filter((code) => !checked.includes(code)), []);
    });

    it('names each company once', () => {
      const { length } = vars.COMPANIES;
      assert.equal(new Set(vars.COMPANIES.map(({ id }) => id)).size, length);
      assert.equal(new Set(vars.COMPANIES.map(({ code }) => code)).size, length);
    });

    it('knows whose DO it is by the start of the number, and no start can be mistaken for another', () => {
      const starts = vars.COMPANIES.map(({ doNumberStart }) => doNumberStart);
      assert.ok(starts.every((start) => /^[A-Z0-9]+-$/.test(start)));
      assert.deepEqual(starts.filter((start, place) => starts.some((other, otherPlace) => place !== otherPlace && other.startsWith(start))), []);
    });
  });
}

describe('the place where the TMS runs (D22)', () => {
  for (const [name, env] of [['production', undefined], ['staging', 'staging']]) {
    const { name: worker, placement, services, hyperdrive, queues } = configOf(env);

    it(`is beside the database on ${name}`, () => {
      assert.deepEqual(placement, { region: 'aws:ap-southeast-1' });
    });

    it(`is also where the queues and the timer work on ${name}, from the moment it has a database`, () => {
      const handsOver = (services ?? []).some(({ binding, service, entrypoint }) => binding === 'SELF' && service === worker && entrypoint === undefined);
      assert.equal(handsOver, hyperdrive.length > 0);
    });

    it(`gets one message at a time on ${name}, so each has all the calls to the ERP that one run may make (D19)`, () => {
      assert.deepEqual(queues.consumers.map(({ max_batch_size }) => max_batch_size), [1, 1]);
    });
  }
});
