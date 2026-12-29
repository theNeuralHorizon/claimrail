/**
 * Probe every active vendor once and store the results. Run with
 * `npm run probe:run`. Does the same work as POST /api/cron/probes.
 *
 * The embedded database (PGlite) belongs to one process at a time: if the app is
 * running on the same folder, it overwrites what this script saved.
 */
import { db, sqlClient, orgs } from '@/lib/db/client';
import { runProbesForOrg } from '@/lib/probes/engine';

async function main() {
  if (globalThis.__claimrailDbBundle?.pglite) {
    console.log('Embedded database: stop the app first, or these results will be lost.\n');
  }
  let probed = 0;
  let recorded = 0;
  for (const org of await db.select().from(orgs)) {
    for (const { vendorName, result, newIncidents } of await runProbesForOrg(org.id)) {
      probed += 1;
      if (result.status !== 'inconclusive') recorded += 1;
      const details = [
        result.latencyMs === null ? null : `${result.latencyMs} ms`,
        result.errorMessage,
        newIncidents > 0 ? `${newIncidents} new incident(s)` : null,
      ].filter(Boolean);
      console.log(`${result.status.padEnd(12)}  ${org.name} / ${vendorName}  ${details.join(', ')}`);
    }
  }
  console.log(`\nProbed ${probed} vendors and recorded ${recorded} results.`);
  // Nothing was learned, so a scheduler should not count this run as a success.
  if (probed > 0 && recorded === 0) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error('Probe run failed:', err);
    process.exitCode = 1;
  })
  .finally(() => sqlClient.end({ timeout: 5 }));
