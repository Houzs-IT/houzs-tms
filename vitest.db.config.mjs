import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { testDatabaseOptions } from './scripts/lib/database-address.mjs';

const { host, port, username, password, database } = testDatabaseOptions(process.env.TMS_TEST_DATABASE_URL);
const addressFor = (login) => `postgres://${login}:${password}@${host}:${port}/${database}`;

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: { SESSION_SIGNING_KEY: 'tms-test-only-signing-key-not-a-secret', TEST_OWNER_DATABASE: addressFor(username) },
        hyperdrives: { HYPERDRIVE: addressFor('tms_app') },
      },
    }),
  ],
  test: { include: ['test-db/**/*.test.ts'], fileParallelism: false },
});
