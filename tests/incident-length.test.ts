import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nanoid } from 'nanoid';

const tmpDb = path.join(os.tmpdir(), `claimrail-test-${nanoid(8)}.db`);
process.env.DATABASE_URL = tmpDb;
process.env.AUTH_SECRET = 'test-secret-long-enough-for-hs256-sign-ok';

const { migrate } = await import('@/lib/db/migrate');
const { db } = await import('@/lib/db/client');
const { vendors, probes, orgs } = await import('@/lib/db/schema');
const { reconcileIncidents } = await import('@/lib/probes/engine');
const { getRecentIncidents } = await import('@/lib/queries');
const { describeIncidentLength } = await import('@/lib/incident-length');

beforeAll(async () => {
  await migrate();
});

afterAll(() => fs.rmSync(tmpDb, { recursive: true, force: true }));

describe('incident length as shown on the dashboard', () => {
  it('tells ended, single-check and running outages apart, per vendor', async () => {
    const orgId = nanoid(16);
    await db.insert(orgs).values({ id: orgId, name: 'T', slug: `t-${nanoid(6)}` });
    const now = Math.floor(Date.now() / 1000);

    // One status per check, five minutes apart, the last one just now.
    const cases: Record<string, Array<'up' | 'down'>> = {
      'one failed check': ['up', 'down', 'up'],
      '10m': ['up', 'down', 'down', 'down', 'up'],
      ongoing: ['up', 'down'],
      'ongoing, 10m so far': ['up', 'down', 'down', 'down'],
    };
    for (const [name, checks] of Object.entries(cases)) {
      const vendorId = nanoid(16);
      await db
        .insert(vendors)
        .values({ id: vendorId, orgId, name, monitorUrl: 'https://x', monthlySpendCents: 1 });
      for (const [i, status] of checks.entries()) {
        const checkedAt = now - (checks.length - 1 - i) * 300;
        await db.insert(probes).values({ id: nanoid(16), vendorId, checkedAt, status });
      }
      await reconcileIncidents(vendorId);
    }

    const shown = (await getRecentIncidents(orgId)).map((r) => [
      r.vendor.name,
      describeIncidentLength(r.incident, r.lastProbeAt),
    ]);
    expect(shown).toHaveLength(4);
    for (const [expected, text] of shown) expect(text).toBe(expected);
  });

  it('treats an incident without an end as ongoing', () => {
    const open = { startedAt: 100, endedAt: null, durationSeconds: null };
    expect(describeIncidentLength(open, 500)).toBe('ongoing');
    expect(describeIncidentLength(open, null)).toBe('ongoing');
  });
});
