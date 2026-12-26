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

describe('reconcileIncidents as time passes', () => {
  /** Probes every 15 minutes, reconciling after each one, as the cron does. */
  async function play(hours: number, isDown: (minute: number) => boolean) {
    const orgId = nanoid(16);
    const vendorId = nanoid(16);
    await db.insert(orgs).values({ id: orgId, name: 'T', slug: `t-${nanoid(6)}` });
    await db
      .insert(vendors)
      .values({ id: vendorId, orgId, name: 'V', monitorUrl: 'https://x', monthlySpendCents: 1 });
    const start = Math.floor(Date.now() / 1000);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (let minute = 0; minute < hours * 60; minute += 15) {
        vi.setSystemTime((start + minute * 60) * 1000);
        await db.insert(probes).values({
          id: nanoid(16),
          vendorId,
          checkedAt: start + minute * 60,
          status: isDown(minute) ? 'down' : 'up',
        });
        await reconcileIncidents(vendorId);
      }
    } finally {
      vi.useRealTimers();
    }
    const rows = await db
      .select()
      .from(incidents)
      .where(eq(incidents.vendorId, vendorId))
      .orderBy(incidents.startedAt);
    return rows.map((r) => ({
      from: (r.startedAt - start) / 60,
      to: ((r.endedAt ?? 0) - start) / 60,
      minutes: (r.durationSeconds ?? 0) / 60,
      severity: r.severity,
    }));
  }

  it('records an outage once, also after its first probes are older than 48 h', async () => {
    const rows = await play(52, (m) => m >= 60 && m <= 120);
    expect(rows).toEqual([{ from: 60, to: 120, minutes: 60, severity: 'critical' }]);
  }, 60_000);

  it('keeps the start of an outage that lasts longer than 48 h', async () => {
    const rows = await play(54, (m) => m >= 60 && m <= 51 * 60);
    expect(rows).toEqual([{ from: 60, to: 3060, minutes: 3000, severity: 'critical' }]);
  }, 60_000);

  it('keeps two outages with a recovery in between apart', async () => {
    const rows = await play(52, (m) => (m >= 60 && m <= 90) || (m >= 120 && m <= 150));
    expect(rows.map((r) => [r.from, r.to])).toEqual([[60, 90], [120, 150]]);
  }, 60_000);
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
