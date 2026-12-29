import { dashboardConfig } from '../../config/dashboard.config';
import { addDays, daysBetween, startOfWeek } from '../shared/dates';
import type { MetricValue, Workout } from '../shared/types';
import { metric, missing, sourceLabel, type MetricContext } from './context';
import { heatmapGrid, type HeatCell } from './habits';

const counts = (w: Workout) => w.completed === true;

export interface PersonalRecord {
  exercise: string;
  weight: number;
  unit: string | null;
  date: string;
  previous: number;
}

function sessionsByDay(ws: Workout[]): Map<string, Workout[]> {
  const m = new Map<string, Workout[]>();
  for (const w of ws.filter(counts)) {
    const list = m.get(w.date);
    if (list) list.push(w);
    else m.set(w.date, [w]);
  }
  return m;
}

export function workoutHeatmap(ctx: MetricContext): HeatCell[] {
  const byDay = sessionsByDay(ctx.e.workouts);
  const hasData = ctx.e.workouts.some((w) => w.completed !== null);
  return heatmapGrid(
    ctx,
    (d) => (!hasData ? null : byDay.has(d) ? Math.min(1, (byDay.get(d)!.reduce((a, w) => a + (w.durationMin ?? 45), 0) || 45) / 90) : 0),
    (d, v) => (v === null ? `${d}: no data` : v === 0 ? `${d}: rest / no workout logged` : `${d}: ${byDay.get(d)!.map((w) => w.title).join(', ')}`),
  );
}

/** A PR is a top weight for an exercise that beat every earlier entry. */
export function personalRecords(ctx: MetricContext, limit = 6): PersonalRecord[] {
  const byExDay = new Map<string, { key: string; exercise: string; weight: number; unit: string | null; date: string }>();
  for (const w of ctx.e.workouts.filter(counts)) {
    for (const x of w.exercises) {
      if (x.weight == null) continue;
      const key = x.exercise.toLowerCase();
      const dayId = `${key}\0${w.date}`;
      const cur = byExDay.get(dayId);
      if (!cur || x.weight > cur.weight) {
        byExDay.set(dayId, { key, exercise: x.exercise, weight: x.weight, unit: x.unit, date: w.date });
      }
    }
  }
  const best = new Map<string, number>();
  const prs: PersonalRecord[] = [];
  for (const e of [...byExDay.values()].sort((a, b) => a.date.localeCompare(b.date))) {
    const prev = best.get(e.key) ?? null;
    if (prev === null || e.weight > prev) {
      best.set(e.key, e.weight);
      if (prev !== null) prs.push({ exercise: e.exercise, weight: e.weight, unit: e.unit, date: e.date, previous: prev });
    }
  }
  return prs.sort((a, b) => b.date.localeCompare(a.date)).slice(0, limit);
}

export function exerciseTrends(ctx: MetricContext, top = 3): { exercise: string; unit: string | null; series: { date: string; value: number | null }[] }[] {
  const byEx = new Map<string, { exercise: string; unit: string | null; pts: Map<string, number> }>();
  for (const w of ctx.e.workouts.filter(counts)) {
    for (const x of w.exercises) {
      if (x.weight == null) continue;
      const key = x.exercise.toLowerCase();
      let entry = byEx.get(key);
      if (!entry) {
        entry = { exercise: x.exercise, unit: x.unit, pts: new Map() };
        byEx.set(key, entry);
      } else if (entry.unit == null && x.unit != null) {
        entry.unit = x.unit;
      }
      const prev = entry.pts.get(w.date);
      if (prev == null || x.weight > prev) entry.pts.set(w.date, x.weight);
    }
  }
  return [...byEx.values()]
    .sort((a, b) => b.pts.size - a.pts.size)
    .slice(0, top)
    .map(({ exercise, unit, pts }) => ({
      exercise,
      unit,
      series: [...pts.entries()]
        .map(([date, value]) => ({ date, value }))
        .sort((a, b) => a.date.localeCompare(b.date)),
    }));
}

export function fitnessMetrics(ctx: MetricContext): Record<string, MetricValue> {
  const out: Record<string, MetricValue> = {};
  const ws = ctx.e.workouts.filter(counts);
  const db = ctx.e.workouts[0]?.prov.database ?? 'Workouts';
  const entity = ctx.fieldNames.training ? 'training' : 'workout';
  const src = sourceLabel(ctx, db, ['date', 'duration'], entity);
  const none = 'No workout log found in Notion yet (Build a Better Me is awaiting intake).';
  const target = dashboardConfig.targets.workoutsPerWeek;

  if (!ctx.e.workouts.length || ctx.e.workouts.every((w) => w.completed === null)) {
    for (const [id, label, unit, period] of [
      ['fitness.workouts7d', 'Workouts · 7 days', 'sessions', 'last 7 days'],
      ['fitness.weekStreak', 'Training streak', 'weeks', 'current'],
      ['fitness.minutes7d', 'Training time · 7 days', 'min', 'last 7 days'],
      ['fitness.lastWorkout', 'Last workout', 'days ago', 'now'],
      ['fitness.today', "Today's workout", null, 'today'],
    ] as const) {
      out[id] = missing(ctx, { id, label, unit, period, source: src, calculation: 'From explicitly completed workout log rows.', note: ctx.e.workouts.length ? 'Workout completion is not recorded; unknown completion cannot be counted as zero or as a completed session.' : none });
    }
    return out;
  }

  const byDay = sessionsByDay(ws);
  const thisWeek = startOfWeek(ctx.today);
  const weeks = Array.from({ length: 12 }, (_, i) => addDays(thisWeek, -7 * (11 - i)));
  const perWeek = weeks.map((wk) => ({ date: wk, value: ws.filter((w) => w.date >= wk && w.date < addDays(wk, 7)).length }));
  const cut7 = addDays(ctx.today, -7);
  const last7 = ws.filter((w) => w.date > cut7 && w.date <= ctx.today);
  const prev7 = ws.filter((w) => w.date > addDays(ctx.today, -14) && w.date <= cut7).length;

  out['fitness.workouts7d'] = metric(ctx, {
    id: 'fitness.workouts7d',
    label: 'Workouts · 7 days',
    value: last7.length,
    unit: 'sessions',
    period: 'last 7 days',
    source: src,
    calculation: 'Workouts explicitly marked completed in the last 7 days. Sparkline: completed sessions per week, 12 weeks.',
    series: perWeek,
    target,
    ratio: target ? Math.min(1, last7.length / target) : null,
    delta: { value: last7.length - prev7, period: 'vs previous 7 days', goodWhen: 'up' },
  });

  let weekStreak = 0;
  const startWk = perWeek[perWeek.length - 1]!.value ? thisWeek : addDays(thisWeek, -7);
  for (let wk = startWk; ws.some((w) => w.date >= wk && w.date < addDays(wk, 7)); wk = addDays(wk, -7)) weekStreak++;
  out['fitness.weekStreak'] = metric(ctx, { id: 'fitness.weekStreak', label: 'Training streak', value: weekStreak, unit: 'weeks', period: 'current', source: src, calculation: 'Consecutive calendar weeks (Mon–Sun) with at least one workout.' });

  const hasAnyDuration = ws.some((w) => w.durationMin != null);
  const last7WithDuration = last7.filter((w) => w.durationMin != null);
  const minutes = last7WithDuration.reduce((a, w) => a + w.durationMin!, 0);
  if (last7.length === 0) {
    out['fitness.minutes7d'] = hasAnyDuration
      ? metric(ctx, { id: 'fitness.minutes7d', label: 'Training time · 7 days', value: 0, unit: 'min', period: 'last 7 days', source: src, calculation: 'Sum of workout durations in the last 7 days.', note: 'No completed workouts in the last 7 days.' })
      : missing(ctx, { id: 'fitness.minutes7d', label: 'Training time · 7 days', unit: 'min', period: 'last 7 days', source: src, calculation: 'Sum of durations.', note: 'No duration property on workout rows.' });
  } else if (last7WithDuration.length > 0) {
    const missingCount = last7.length - last7WithDuration.length;
    out['fitness.minutes7d'] = metric(ctx, {
      id: 'fitness.minutes7d',
      label: 'Training time · 7 days',
      value: minutes,
      unit: 'min',
      period: 'last 7 days',
      source: src,
      calculation: 'Sum of workout durations in the last 7 days.',
      ...(missingCount > 0 ? { note: `${missingCount} recent workout${missingCount === 1 ? '' : 's'} missing duration.` } : {}),
    });
  } else {
    out['fitness.minutes7d'] = missing(ctx, {
      id: 'fitness.minutes7d',
      label: 'Training time · 7 days',
      unit: 'min',
      period: 'last 7 days',
      source: src,
      calculation: 'Sum of durations.',
      note: hasAnyDuration ? 'Duration not recorded for workouts in the last 7 days.' : 'No duration property on workout rows.',
    });
  }

  const lastDate = [...byDay.keys()].filter((d) => d <= ctx.today).sort().pop() ?? null;
  out['fitness.lastWorkout'] = lastDate
    ? metric(ctx, { id: 'fitness.lastWorkout', label: 'Last workout', value: daysBetween(lastDate, ctx.today), unit: 'days ago', period: 'now', source: src, calculation: 'Days since the most recent logged workout.', note: byDay.get(lastDate)!.map((w) => w.title).join(', ') })
    : missing(ctx, { id: 'fitness.lastWorkout', label: 'Last workout', unit: 'days ago', period: 'now', source: src, calculation: 'Days since last workout.', note: 'No workouts logged yet.' });

  const todays = byDay.get(ctx.today) ?? [];
  out['fitness.today'] = metric(ctx, {
    id: 'fitness.today',
    label: "Today's workout",
    value: todays.length,
    display: todays.length ? todays.map((w) => w.title).join(', ') : 'Not logged',
    unit: null,
    period: 'today',
    source: src,
    calculation: 'Workout rows dated today.',
    quality: 'real',
  });
  return out;
}
