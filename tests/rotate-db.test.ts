import { beforeEach, describe, expect, it, vi } from 'vitest';
import { rotate } from '../scripts/rotate-db.mjs';

const DAY = 24 * 60 * 60 * 1000;
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString();

interface Db { id: string; name: string; plan: string; expiresAt: string | null; status: string }

/** In-memory Render that enforces the one-free-database rule. */
function fakeRender(dbs: Db[], currentId: string) {
  const state = {
    dbs: [...dbs],
    url: `postgresql://u:p@${currentId}/claimrail`,
    deploys: [] as { deploy: { id: string; status: string; createdAt: string } }[],
    calls: [] as string[],
    failOn: null as string | null,
  };
  const fail = (status: number, message: string) =>
    Object.assign(new Error(message), { status });

  const render = async (path: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? 'GET';
    const call = `${method} ${path.split('?')[0]}`;
    state.calls.push(call);
    if (state.failOn === call) throw fail(500, `injected failure: ${call}`);

    if (path.includes('/env-vars/')) {
      state.url = JSON.parse(init.body!).value;
      state.deploys.unshift({
        deploy: { id: 'dep-1', status: 'live', createdAt: new Date(Date.now() + 1000).toISOString() },
      });
      return {};
    }
    if (path.endsWith('/env-vars')) return [{ envVar: { key: 'DATABASE_URL', value: state.url } }];
    if (path.includes('/deploys')) return state.deploys;
    if (path.startsWith('/postgres?')) return state.dbs.map((postgres) => ({ postgres, cursor: 'c' }));
    if (path === '/postgres' && method === 'POST') {
      if (state.dbs.some((d) => d.plan === 'free')) {
        throw fail(400, 'cannot have more than one active free tier database');
      }
      const db = {
        id: `dpg-new${state.calls.length}-a`, name: JSON.parse(init.body!).name,
        plan: 'free', expiresAt: inDays(30), status: 'available',
      };
      state.dbs.push(db);
      return db;
    }
    const id = path.split('/')[2]!;
    const db = state.dbs.find((d) => d.id === id);
    if (!db) throw fail(404, `not found: ${id}`);
    if (method === 'DELETE') {
      state.dbs = state.dbs.filter((d) => d !== db);
      return null;
    }
    if (path.endsWith('/connection-info')) {
      return {
        internalConnectionString: `postgresql://u:p@${id}/claimrail`,
        externalConnectionString: `postgresql://u:p@${id}.virginia-postgres.render.com/claimrail`,
      };
    }
    return db;
  };
  return { state, render };
}

const free = (id: string, days: number, name = `claimrail-db-${id}`): Db => ({
  id, name, plan: 'free', expiresAt: inDays(days), status: 'available',
});

/** Like a GitHub runner: Render's private hostnames don't resolve. */
const migrateFromOutside = vi.fn(async (url: string) => {
  const host = new URL(url).hostname;
  if (!host.includes('.')) throw new Error(`getaddrinfo EAI_AGAIN ${host}`);
});

function run(fake: ReturnType<typeof fakeRender>, overrides = {}) {
  return rotate({
    render: fake.render, serviceId: 'srv-1', ownerId: 'tea-1', appUrl: 'https://app.test',
    migrate: migrateFromOutside, sleep: async () => {},
    fetchHealth: async () => Response.json({ checks: { db: { ok: true } } }),
    ...overrides,
  });
}

/** The service must end on a database that exists, via its private hostname. */
function expectServiceHealthy({ state }: ReturnType<typeof fakeRender>) {
  expect(state.dbs.map((d) => d.id)).toContain(new URL(state.url).hostname);
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  migrateFromOutside.mockClear();
});

describe('rotate-db', () => {
  it('changes nothing when the database is not close to expiry', async () => {
    const fake = fakeRender([free('dpg-old-a', 20)], 'dpg-old-a');
    expect(await run(fake)).toEqual({ rotated: false });
    expect(fake.state.calls.every((c) => c.startsWith('GET'))).toBe(true);
  });

  it('migrates over the external hostname and gives the service the internal one', async () => {
    const fake = fakeRender([free('dpg-old-a', 6)], 'dpg-old-a');
    await run(fake);
    expect(migrateFromOutside.mock.calls[0]![0]).toContain('.render.com');
    expect(new URL(fake.state.url).hostname).not.toContain('.');
    expectServiceHealthy(fake);
  });

  it('recovers when the current database is already gone', async () => {
    const fake = fakeRender([], 'dpg-gone-a');
    expect(await run(fake)).toMatchObject({ rotated: true, from: 'dpg-gone-a' });
    expectServiceHealthy(fake);
  });

  it.each([
    'POST /postgres',
    'PUT /services/srv-1/env-vars/DATABASE_URL',
  ])('the next run recovers after dying at %s', async (step) => {
    const fake = fakeRender([free('dpg-old-a', 6)], 'dpg-old-a');
    fake.state.failOn = step;
    await expect(run(fake)).rejects.toThrow('injected failure');
    fake.state.failOn = null;
    await run(fake);
    expectServiceHealthy(fake);
    expect(fake.state.dbs).toHaveLength(1);
  });

  it('the next run recovers after dying in the migration', async () => {
    const fake = fakeRender([free('dpg-old-a', 6)], 'dpg-old-a');
    const broken = async () => { throw new Error('migration died'); };
    await expect(run(fake, { migrate: broken })).rejects.toThrow('migration died');
    await run(fake);
    expectServiceHealthy(fake);
    expect(fake.state.dbs).toHaveLength(1);
  });

  it('replaces a leftover database that is itself about to expire', async () => {
    const fake = fakeRender([free('dpg-stale-a', 2)], 'dpg-gone-a');
    await run(fake);
    expect(fake.state.dbs.map((d) => d.id)).not.toContain('dpg-stale-a');
    expectServiceHealthy(fake);
  });

  it('a second run straight after a rotation does nothing', async () => {
    const fake = fakeRender([free('dpg-old-a', 6)], 'dpg-old-a');
    await run(fake);
    const url = fake.state.url;
    expect(await run(fake)).toEqual({ rotated: false });
    expect(fake.state.url).toBe(url);
  });

  it('never deletes a database that belongs to another project', async () => {
    const other = free('dpg-other-a', 2, 'someone-elses-db');
    const fake = fakeRender([other], 'dpg-gone-a');
    await expect(run(fake)).rejects.toThrow('more than one active free tier');
    expect(fake.state.dbs).toEqual([other]);
  });

  it('stops without creating or deleting when the API errors on the lookup', async () => {
    const fake = fakeRender([free('dpg-old-a', 6)], 'dpg-old-a');
    fake.state.failOn = 'GET /postgres/dpg-old-a';
    await expect(run(fake)).rejects.toThrow('injected failure');
    expect(fake.state.calls.some((c) => /^(POST|DELETE|PUT)/.test(c))).toBe(false);
  });
});
