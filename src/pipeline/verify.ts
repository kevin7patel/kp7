/**
 * VERIFY: invariants that must hold before a payload is published.
 * A failing check blocks publication (the previous good payload stays live).
 */
import { isValidDateString } from '../shared/dates';
import type { DashboardPayload, VerificationCheck } from '../shared/types';
import { computeDashboard, type DashboardModel } from '../metrics';
import { compactId, type RawBundle } from './sources/types';

export function verify(
  payload: DashboardPayload,
  raw: RawBundle,
  now: Date,
  excluded: Record<string, number> = {},
  precomputed?: DashboardModel,
): { ok: boolean; checks: VerificationCheck[] } {
  const checks: VerificationCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const e = payload.entities;

  // 1. Row counts: every source row became exactly one entity.
  for (const [entity, list] of [
    ['task', e.tasks],
    ['project', e.projects],
    ['goal', e.goals],
  ] as const) {
    const rawCount = raw.dataSources.filter((d) => d.entity === entity).reduce((a, d) => a + d.rows.length, 0);
    const dropped = excluded[entity] ?? 0;
    add(`${entity} rows preserved`, rawCount - dropped === list.length, `${list.length} normalized / ${rawCount} source rows${dropped ? ` (${dropped} excluded as test data)` : ''}`);
  }

  // 2. IDs unique.
  const ids = [...e.tasks, ...e.projects, ...e.goals].map((x) => compactId(x.id));
  const dupCount = ids.length - new Set(ids).size;
  add('unique record ids', dupCount === 0, dupCount ? `${dupCount} duplicate id${dupCount === 1 ? '' : 's'} in ${ids.length} records` : `${ids.length} ids`);

  // 3. Dates parse.
  const dates = [
    ...e.tasks.flatMap((t) => [t.due, t.completedAt, t.lastEditedAt]),
    ...e.goals.map((g) => g.due),
    ...e.workouts.map((w) => w.date),
    ...e.nutrition.map((n) => n.date),
    ...e.health.map((h) => h.date),
    ...e.dailyLogs.map((d) => d.date),
  ].filter((d): d is string => d != null);
  const bad = dates.filter((d) => !isValidDateString(d));
  add('dates valid', bad.length === 0, bad.length ? `invalid: ${bad.slice(0, 3).join(', ')}` : `${dates.length} dates`);

  // 4. Provenance: real payloads contain no demo records, and every record is stamped.
  const provs = [...e.tasks, ...e.projects, ...e.goals, ...e.workouts, ...e.nutrition, ...e.health, ...e.dailyLogs].map((x) => x.prov.source);
  const demoCount = provs.filter((p) => p === 'demo').length;
  const noDemo = payload.source.kind === 'demo' || demoCount === 0;
  add(
    'no demo data in real payload',
    noDemo,
    noDemo ? `${provs.length} records stamped ${payload.source.kind}` : `${demoCount} demo record${demoCount === 1 ? '' : 's'} in ${payload.source.kind} payload`,
  );
  const mismatched = provs.filter((p) => p !== payload.source.kind).length;
  add(
    'provenance stamped',
    mismatched === 0,
    mismatched ? `${mismatched} of ${provs.length} records do not match ${payload.source.kind}` : 'all records carry the source kind',
  );

  // 5. Metrics compute without NaN/Infinity and ratios stay in range.
  try {
    const model = precomputed ?? computeDashboard(payload, now, payload.timezone);
    const all = [...Object.values(model.metrics), ...model.health];
    const broken = all.filter((m) => (m.value != null && !Number.isFinite(m.value)) || (m.ratio != null && (m.ratio < 0 || m.ratio > 1)));
    add('metrics finite', broken.length === 0, broken.length ? broken.map((m) => m.id).join(', ') : `${all.length} metrics`);
    const missingCount = all.filter((m) => m.quality === 'missing').length;
    const missingWithoutReason = all.filter((m) => m.quality === 'missing' && !m.note);
    add(
      'missing metrics explain why',
      missingWithoutReason.length === 0,
      missingWithoutReason.length
        ? `${missingWithoutReason.length} missing without reason: ${missingWithoutReason.map((m) => m.id).join(', ')}`
        : `${missingCount} missing, all with reasons`,
    );
  } catch (err) {
    add('metrics finite', false, (err as Error).message);
  }

  // 6. Size guard for static hosting.
  const size = JSON.stringify(payload).length;
  add('payload size', size < 5_000_000, `${(size / 1024).toFixed(1)} KiB`);

  return { ok: checks.every((c) => c.ok), checks };
}
