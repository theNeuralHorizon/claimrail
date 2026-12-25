/**
 * Integration test for the probe reconciler. Uses a throw-away in-memory DB
 * file so we can exercise real drizzle inserts + reconcileIncidents end-to-end.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import dns from 'node:dns/promises';
import { nanoid } from 'nanoid';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const tmpDb = path.join(os.tmpdir(), `claimrail-test-${nanoid(8)}.db`);
process.env.DATABASE_URL = tmpDb;
process.env.AUTH_SECRET = 'test-secret-long-enough-for-hs256-sign-ok';

const { migrate } = await import('@/lib/db/migrate');
const { db } = await import('@/lib/db/client');
const { vendors, probes, orgs, incidents } = await import('@/lib/db/schema');
const { reconcileIncidents, runProbesForOrg } = await import('@/lib/probes/engine');
const { eq } = await import('drizzle-orm');

beforeAll(async () => {
  await migrate();
});

afterAll(() => {
  try {
    fs.unlinkSync(tmpDb);
  } catch {
    /* ok */
  }
});

describe('reconcileIncidents', () => {
  it('creates incident rows from a stream of down probes', async () => {
    const orgId = nanoid(16);
    const vendorId = nanoid(16);
    await db.insert(orgs).values({ id: orgId, name: 'T', slug: `t-${nanoid(6)}` });
    await db
      .insert(vendors)
      .values({ id: vendorId, orgId, name: 'V', monitorUrl: 'https://x', monthlySpendCents: 10000 })
      ;

    const now = Math.floor(Date.now() / 1000);
    // Insert 5 consecutive down probes within last hour
    for (let i = 0; i < 5; i++) {
      await db
        .insert(probes)
        .values({
          id: nanoid(16),
          vendorId,
          checkedAt: now - i * 60,
          status: 'down',
          httpStatus: 503,
          latencyMs: null,
          errorMessage: 'boom',
        })
        ;
    }
    // Plus an up probe just after
    await db
      .insert(probes)
      .values({
        id: nanoid(16),
        vendorId,
        checkedAt: now + 60,
        status: 'up',
        httpStatus: 200,
        latencyMs: 150,
        errorMessage: null,
      })
      ;

    const newCount = await reconcileIncidents(vendorId);
    expect(newCount).toBe(1);

    const rows = await db.select().from(incidents).where(eq(incidents.vendorId, vendorId));
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe('auto');
    expect(rows[0].durationSeconds).toBeGreaterThan(0);
  });

  it('is idempotent — running twice does not duplicate', async () => {
    const orgId = nanoid(16);
    const vendorId = nanoid(16);
    await db.insert(orgs).values({ id: orgId, name: 'T2', slug: `t2-${nanoid(6)}` });
    await db
      .insert(vendors)
      .values({ id: vendorId, orgId, name: 'V2', monitorUrl: 'https://x', monthlySpendCents: 1 })
      ;
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 3; i++) {
      await db
        .insert(probes)
        .values({
          id: nanoid(16),
          vendorId,
          checkedAt: now - i * 60,
          status: 'down',
          httpStatus: 503,
          latencyMs: null,
          errorMessage: null,
        })
        ;
    }

    await reconcileIncidents(vendorId);
    await reconcileIncidents(vendorId);
    const rows = await db.select().from(incidents).where(eq(incidents.vendorId, vendorId));
    expect(rows).toHaveLength(1);
  });
});

describe('runProbesForOrg', () => {
  it('records nothing against any vendor when our own network is down', async () => {
    const orgId = nanoid(16);
    await db.insert(orgs).values({ id: orgId, name: 'T3', slug: `t3-${nanoid(6)}` });
    const vendorIds = [nanoid(16), nanoid(16)];
    for (const id of vendorIds) {
      await db
        .insert(vendors)
        .values({ id, orgId, name: id, monitorUrl: 'https://example.com', monthlySpendCents: 1 });
    }
    vi.spyOn(dns, 'lookup').mockRejectedValue(new Error('getaddrinfo EAI_AGAIN'));
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('fetch failed')));

    const summaries = await runProbesForOrg(orgId);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();

    expect(summaries.map((s) => s.result.status)).toEqual(['inconclusive', 'inconclusive']);
    for (const id of vendorIds) {
      expect(await db.select().from(probes).where(eq(probes.vendorId, id))).toHaveLength(0);
      expect(await db.select().from(incidents).where(eq(incidents.vendorId, id))).toHaveLength(0);
    }
  });
});
