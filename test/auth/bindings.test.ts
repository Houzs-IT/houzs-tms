import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { AuthBindings } from '../../src/auth/middleware';

describe('AuthBindings', () => {
  it('lets TMS code read the ERP sign-out list and refuses, at typecheck, any write to it (D8)', async () => {
    const signOutList: AuthBindings['SESSION_CACHE'] = env.SESSION_CACHE;
    expect(await signOutList.get('sess:revoked-uid:404')).toBeNull();
    // @ts-expect-error the TMS must not write the sign-out list
    expect(typeof signOutList.put).toBe('function');
    // @ts-expect-error the TMS must not delete from the sign-out list
    expect(typeof signOutList.delete).toBe('function');
  });
});
