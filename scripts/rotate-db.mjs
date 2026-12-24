/* eslint-disable no-console */
// Rotates the free-tier Render Postgres database before it expires (free
// Postgres instances are deleted 30 days after creation — see the incident
// where dpg-d7mae0hkh4rs73ajen5g-a silently vanished and every DB-touching
// request started throwing ENOTFOUND).
//
// Stateless by design: it reads the *current* DATABASE_URL straight off the
// live web service, extracts the Postgres id from the hostname, and checks
// that instance's expiresAt. Nothing is cached between runs, so there's no
// drift to get out of sync.
//
// Steps when rotation is due (expiresAt within ROTATE_WITHIN_DAYS):
//   1. Delete the old Postgres instance.
//   2. Create a new free Postgres instance in the same region.
//   3. Wait for it to become available, fetch its connection info.
//   4. Run migrations against it (drizzle — lib/db/migrate.ts).
//   5. Point the web service's DATABASE_URL at it (Render auto-redeploys).
//   6. Wait for the new deploy to go live, smoke-test /api/health.
//
// Delete-then-create (not the other way round) because Render's free plan
// allows only one active free Postgres instance per account — attempting
// to create the replacement before deleting the old one is rejected with
// "cannot have more than one active free tier database". That means a
// real downtime window during rotation (old DB gone until the new one is
// migrated and cut over, typically well under a minute) — acceptable for
// a low-traffic app, but worth knowing if this ever gets busier: upgrade
// off the free Postgres plan and drop this workflow, or switch it to
// create-then-delete once on a plan that allows two concurrent instances.
//
// If any step after (1) fails, prod has NO working database until the next
// run, so every run must be able to pick up where a dead one stopped:
//   - current database is gone (404)  → rotation is due, nothing to delete
//   - a claimrail-db-* instance that the service doesn't use already exists
//     → an earlier run created it and died; reuse it, or replace it if it is
//       close to expiry (the free plan would reject a second instance)
// This happened for real on 2026-10-08: step 4 failed after step 1, and all
// 39 daily runs after it died on the 404 instead of recovering.
//
// Step 4 runs on a GitHub runner, outside Render's private network, so it
// must use the *external* connection string. The service gets the internal one.
//
// Required env:
//   RENDER_API_KEY   Render API key (Account Settings → API Keys)
//   SERVICE_ID       srv-… id of the claimrail web service
//   OWNER_ID         tea-… workspace id to create the new Postgres under
// Optional env:
//   ROTATE_WITHIN_DAYS   default 7
//   REGION               default virginia
//   APP_URL              default https://claimrail-tj98.onrender.com

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const API = 'https://api.render.com/v1';
const DB_NAME_PREFIX = 'claimrail-db-';

function requireEnv(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`::error::Missing required env var ${name}`);
    process.exit(1);
  }
  return v;
}

function createRenderClient(key) {
  return async function render(path, init = {}) {
    const res = await fetch(`${API}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const err = new Error(`Render API ${init.method ?? 'GET'} ${path} → ${res.status}: ${body}`);
      err.status = res.status;
      throw err;
    }
    if (res.status === 204) return null;
    return res.json();
  };
}

function runMigrations(databaseUrl) {
  execFileSync('npx', ['tsx', 'lib/db/migrate.ts'], {
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'inherit',
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function poll(fn, { intervalMs = 5000, timeoutMs = 180_000, label, sleep }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await fn();
    if (result) return result;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`);
    await sleep(intervalMs);
  }
}

function currentPostgresIdFromUrl(databaseUrl) {
  // postgresql://user:pass@dpg-xxxxx-a/dbname
  const host = new URL(databaseUrl).hostname;
  if (!/^dpg-[a-z0-9]+-a$/.test(host)) {
    throw new Error(`Unexpected DATABASE_URL host shape: ${host}`);
  }
  return host;
}

async function getPostgres(render, id) {
  try {
    return await render(`/postgres/${id}`);
  } catch (err) {
    // Only "it's gone" means gone. Auth or server errors must stop the run
    // before it creates or deletes anything.
    if (err.status === 404) return null;
    throw err;
  }
}

/** Free claimrail-db-* instances in the workspace. Never returns anything else. */
async function listOwnDatabases(render, ownerId) {
  const page = await render(`/postgres?ownerId=${encodeURIComponent(ownerId)}&limit=100`);
  return page
    .map((entry) => entry.postgres)
    .filter((db) => db.plan === 'free' && db.name.startsWith(DB_NAME_PREFIX));
}

/** Days until expiry, or null when the instance never expires. */
function daysLeft(db) {
  if (!db.expiresAt) return null;
  return (new Date(db.expiresAt).getTime() - Date.now()) / (1000 * 60 * 60 * 24);
}

export async function rotate({
  render,
  serviceId,
  ownerId,
  rotateWithinDays = 7,
  region = 'virginia',
  appUrl,
  migrate = runMigrations,
  fetchHealth = fetch,
  sleep = wait,
}) {
  console.log('→ reading current DATABASE_URL from the live service');
  const envVars = await render(`/services/${serviceId}/env-vars`);
  const dbVar = envVars.find((v) => v.envVar?.key === 'DATABASE_URL');
  if (!dbVar) throw new Error('DATABASE_URL not set on service — nothing to rotate');
  const currentDbId = currentPostgresIdFromUrl(dbVar.envVar.value);
  console.log(`  current Postgres id: ${currentDbId}`);

  const current = await getPostgres(render, currentDbId);
  if (current) {
    const left = daysLeft(current);
    if (left === null) {
      console.log('✓ current database has no expiry (paid plan) — nothing to do');
      return { rotated: false };
    }
    console.log(`  expiresAt: ${current.expiresAt} (${left.toFixed(1)} days left)`);
    if (left > rotateWithinDays) {
      console.log(`✓ not due for rotation yet (threshold ${rotateWithinDays}d)`);
      return { rotated: false };
    }
    console.log(`→ rotation due — deleting old Postgres instance ${currentDbId} first`);
    console.log('  (free plan allows only one active free Postgres at a time)');
    await render(`/postgres/${currentDbId}`, { method: 'DELETE' });
  } else {
    console.log('::warning::The database the service points at no longer exists — recovering');
  }

  let newDbId = null;
  for (const db of await listOwnDatabases(render, ownerId)) {
    if (db.id === currentDbId) continue;
    const left = daysLeft(db);
    if (newDbId === null && (left === null || left > rotateWithinDays)) {
      console.log(`→ reusing ${db.id}, left behind by an earlier run`);
      newDbId = db.id;
    } else if (left !== null) {
      console.log(`→ deleting ${db.id}, left behind by an earlier run`);
      await render(`/postgres/${db.id}`, { method: 'DELETE' });
    }
  }

  if (newDbId === null) {
    console.log('→ creating new Postgres instance');
    const created = await render('/postgres', {
      method: 'POST',
      body: JSON.stringify({
        name: `${DB_NAME_PREFIX}${Date.now()}`,
        ownerId,
        plan: 'free',
        region,
        version: '17',
      }),
    });
    newDbId = created.id;
    console.log(`  created ${newDbId}`);
  }

  console.log(`→ waiting for ${newDbId} to become available`);
  await poll(
    async () => {
      const db = await render(`/postgres/${newDbId}`);
      return db.status === 'available' ? db : null;
    },
    { label: 'new Postgres available', timeoutMs: 180_000, sleep },
  );

  const conn = await render(`/postgres/${newDbId}/connection-info`);
  const newDatabaseUrl = conn.internalConnectionString;
  const migrationUrl = conn.externalConnectionString;
  if (!newDatabaseUrl || !migrationUrl) {
    throw new Error('connection-info is missing the internal or external connection string');
  }

  console.log('→ running migrations against the new database');
  await migrate(migrationUrl);

  console.log('→ pointing the live service at the new database');
  const cutoverStartedAt = Date.now();
  await render(`/services/${serviceId}/env-vars/DATABASE_URL`, {
    method: 'PUT',
    body: JSON.stringify({ value: newDatabaseUrl }),
  });

  console.log('→ waiting for the resulting deploy to go live');
  const deploy = await poll(
    async () => {
      const deploys = await render(`/services/${serviceId}/deploys?limit=5`);
      // Only consider deploys created after the env var update — an older
      // "live" deploy already in the list would otherwise pass immediately.
      const latest = deploys
        .map((d) => d.deploy)
        .find((d) => new Date(d.createdAt).getTime() >= cutoverStartedAt);
      if (!latest) return null;
      if (latest.status === 'live') return latest;
      if (['build_failed', 'update_failed', 'deactivated', 'canceled'].includes(latest.status)) {
        throw new Error(`Deploy ${latest.id} ended with status ${latest.status}`);
      }
      return null;
    },
    { label: 'new deploy live', timeoutMs: 300_000, sleep },
  );
  console.log(`  deploy ${deploy.id} is live`);

  console.log('→ smoke-testing /api/health');
  const health = await poll(
    async () => {
      const res = await fetchHealth(`${appUrl}/api/health`).catch(() => null);
      if (!res || !res.ok) return null;
      const body = await res.json();
      return body?.checks?.db?.ok ? body : null;
    },
    { label: '/api/health db.ok', timeoutMs: 60_000, intervalMs: 5000, sleep },
  );
  console.log(`  health OK: ${JSON.stringify(health.checks)}`);

  console.log(`✓ rotation complete: ${currentDbId} → ${newDbId}`);
  return { rotated: true, from: currentDbId, to: newDbId };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await rotate({
    render: createRenderClient(requireEnv('RENDER_API_KEY')),
    serviceId: requireEnv('SERVICE_ID'),
    ownerId: requireEnv('OWNER_ID'),
    rotateWithinDays: Number(process.env.ROTATE_WITHIN_DAYS ?? '7'),
    region: process.env.REGION ?? 'virginia',
    appUrl: process.env.APP_URL ?? 'https://claimrail-tj98.onrender.com',
  });
}
