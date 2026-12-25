import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Next.js bundles pages and server actions separately, so lib/db/client.ts
 * is evaluated more than once in a single production process.
 */
describe('database client', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    globalThis.__claimrailDbBundle = undefined;
  });

  it.each(['production', 'development'])(
    'is shared by every copy of the module in %s',
    async (env) => {
      vi.stubEnv('NODE_ENV', env);
      vi.stubEnv('DATABASE_URL', 'pglite::memory:');
      globalThis.__claimrailDbBundle = undefined;

      vi.resetModules();
      const first = await import('../lib/db/client');
      vi.resetModules();
      const second = await import('../lib/db/client');

      expect(second).not.toBe(first);
      expect(second.db).toBe(first.db);
      await first.sqlClient.end();
    },
  );
});
