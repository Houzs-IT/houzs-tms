import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { unstable_readConfig } from 'wrangler';

const configOf = (env) => unstable_readConfig({ config: 'wrangler.jsonc', env }, { hideWarnings: true });

for (const [name, env] of [['production', undefined], ['staging', 'staging']]) {
  const { triggers, vars } = configOf(env);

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
  });
}
