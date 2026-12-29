/**
 * Runs the documented `npm run probe:run` command itself. The vendor URL is
 * rejected before any request is sent, so the test needs no network.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claimrail-probe-run-'));
process.env.DATABASE_URL = path.join(dir, 'db');
process.env.AUTH_SECRET = 'test-secret-long-enough-for-hs256-sign-ok';

const { migrate } = await import('@/lib/db/migrate');
const { db, sqlClient, orgs, vendors } = await import('@/lib/db/client');

beforeAll(async () => {
  await migrate();
  await db.insert(orgs).values({ id: 'org', name: 'Acme', slug: 'acme' });
  const vendor = { orgId: 'org', monitorUrl: 'http://127.0.0.1/' };
  await db.insert(vendors).values([
    { ...vendor, id: 'active', name: 'Active vendor' },
    { ...vendor, id: 'paused', name: 'Paused vendor', isActive: false },
  ]);
  // The command needs the embedded database to itself.
  await sqlClient.end();
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

it('probes active vendors and fails when it could record nothing', () => {
  const run = spawnSync('npm', ['run', '--silent', 'probe:run'], { encoding: 'utf8' });
  expect(run.stderr).toBe('');
  expect(run.stdout).toMatch(/inconclusive +Acme \/ Active vendor +URL rejected/);
  expect(run.stdout).not.toContain('Paused vendor');
  expect(run.stdout).toContain('Probed 1 vendors and recorded 0 results.');
  expect(run.status).toBe(1);
}, 30_000);
