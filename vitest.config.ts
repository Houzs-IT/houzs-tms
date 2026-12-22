import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: { bindings: { SESSION_SIGNING_KEY: 'tms-test-only-signing-key-not-a-secret' } },
    }),
  ],
  test: { include: ['test/**/*.test.ts'] },
});
