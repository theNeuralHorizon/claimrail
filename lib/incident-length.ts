import { formatDuration } from '@/lib/sla/engine';

/**
 * How long an incident lasted, in words.
 *
 * An incident is stored with the time of its last failed check as its end, also
 * while the vendor is still down. It is over once a later check exists.
 */
export function describeIncidentLength(
  incident: { startedAt: number; endedAt: number | null; durationSeconds: number | null },
  lastProbeAt: number | null,
): string {
  const seconds = incident.durationSeconds ?? 0;
  const ongoing =
    incident.endedAt == null || (lastProbeAt != null && incident.endedAt >= lastProbeAt);
  if (ongoing) return seconds > 0 ? `ongoing, ${formatDuration(seconds)} so far` : 'ongoing';
  // The first and last failed check are the same one, so the length is unknown.
  return seconds > 0 ? formatDuration(seconds) : 'one failed check';
}
