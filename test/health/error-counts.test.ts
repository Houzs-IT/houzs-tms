import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { counterStoreOf, flushErrorCounts, readErrorCounts, watchErrors } from '../../src/health/error-counts';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('error counting for the health report', () => {
  it('counts each structured console.error by its event, across hour buckets, for 24 hours', async () => {
    vi.spyOn(console, 'error').mockReturnValue();
    watchErrors();
    console.error({ event: 'push-failed', reason: 'one' });
    console.error({ event: 'push-failed', reason: 'two' });
    console.error({ event: 'request-failed' });
    console.error('free text is not counted');
    await flushErrorCounts(env.SESSION_CACHE, new Date('2027-01-03T10:30:00Z'));
    console.error({ event: 'push-failed', reason: 'three' });
    await flushErrorCounts(env.SESSION_CACHE, new Date('2027-01-03T11:10:00Z'));
    expect(await readErrorCounts(env.SESSION_CACHE, new Date('2027-01-03T11:20:00Z'))).toEqual({ 'push-failed': 3, 'request-failed': 1 });
    expect(await readErrorCounts(env.SESSION_CACHE, new Date('2027-01-05T11:20:00Z'))).toEqual({});
  });

  it('finds the counter store only in bindings that carry one', () => {
    expect(counterStoreOf({ SESSION_CACHE: env.SESSION_CACHE })).not.toBeNull();
    expect(counterStoreOf({})).toBeNull();
    expect(counterStoreOf(undefined)).toBeNull();
  });
});
