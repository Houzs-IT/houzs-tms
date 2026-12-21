import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

describe('GET /api/tms/health', () => {
  it('answers ok inside the Workers runtime', async () => {
    const res = await exports.default.fetch('https://tms.test/api/tms/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('answers 404 for an unknown path', async () => {
    const res = await exports.default.fetch('https://tms.test/api/tms/nope');
    expect(res.status).toBe(404);
  });
});
