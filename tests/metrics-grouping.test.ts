import { describe, expect, it } from 'vitest';
import { makeContext } from '../src/metrics/context';
import { demoPayload } from '../src/metrics/demo';
import { exerciseTrends, fitnessMetrics, workoutHeatmap } from '../src/metrics/fitness';
import { healthMetrics } from '../src/metrics/health';
import { completedOn, taskMetrics } from '../src/metrics/tasks';
import { hourInTz } from '../src/shared/dates';
import type { Entities, HealthSample, Task, Workout } from '../src/shared/types';

// All records here are invented.
const TZ = 'America/Chicago';
const now = new Date('2026-06-10T17:00:00Z');
const prov = { source: 'notion-api' as const, database: 'Invented' };

function contextWith(entities: Partial<Entities>) {
  const payload = demoPayload(now, TZ);
  return makeContext({ ...payload, entities: { ...payload.entities, ...entities } }, now, TZ);
}

const workout = (id: string, date: string, lifts: [string, number | null][] = [], completed: boolean | null = true): Workout => ({
  id, date, title: `Session ${id}`, type: null, durationMin: 30, completed, url: null, prov,
  exercises: lifts.map(([exercise, weight]) => ({ exercise, weight, sets: null, reps: null, unit: 'lb' })),
});

const sample = (id: string, metric: string, date: string, value: number): HealthSample => ({ id, metric, label: metric, date, value, unit: 'u', prov });

describe('hourInTz', () => {
  it('keeps timezones apart when calls alternate', () => {
    const iso = '2026-06-10T19:30:00Z';
    for (let i = 0; i < 3; i++) {
      expect(hourInTz(iso, 'America/Chicago')).toBe(14);
      expect(hourInTz(iso, 'Asia/Tokyo')).toBe(4);
    }
  });

  it('follows DST changes and reports midnight as 0', () => {
    expect(hourInTz('2026-03-08T07:59:00Z', TZ)).toBe(1); // CST
    expect(hourInTz('2026-03-08T08:00:00Z', TZ)).toBe(3); // CDT: 2 AM is skipped
    expect(hourInTz('2026-11-01T06:30:00Z', TZ)).toBe(1); // CDT
    expect(hourInTz('2026-11-01T07:30:00Z', TZ)).toBe(1); // CST: 1 AM repeats
    expect(hourInTz('2026-06-10T05:00:00Z', TZ)).toBe(0);
  });
});

describe('grouping order', () => {
  it('groups completed tasks by local day in source order', () => {
    const template = demoPayload(now, TZ).entities.tasks[0]!;
    const task = (id: string, completedAt: string | null): Task => ({ ...template, id, statusGroup: 'done', completedAt });
    const ctx = contextWith({
      tasks: [task('a', '2026-06-10T15:00:00Z'), task('b', '2026-06-10T03:00:00Z'), task('c', '2026-06-10'), task('d', null), task('e', '2026-06-09')],
    });
    expect([...completedOn(ctx)].map(([day, ts]) => [day, ts.map((t) => t.id)])).toEqual([
      ['2026-06-10', ['a', 'c']],
      ['2026-06-09', ['b', 'e']],
    ]);
  });

  it('counts open tasks due on the first day of the 7-day window but not the day before', () => {
    const template = demoPayload(now, TZ).entities.tasks[0]!;
    const open = (id: string, due: string): Task => ({ ...template, id, due, dueHasTime: false, statusGroup: 'todo', completedAt: null, deferred: false });
    const done: Task = { ...template, id: 'done', statusGroup: 'done', completedAt: '2026-06-10' };
    const rate = taskMetrics(contextWith({ tasks: [done, open('in', '2026-06-04'), open('out', '2026-06-03')] }))['tasks.completionRate7d'];
    expect(rate?.value).toBe(50);
  });

  it('lists same-day workouts in source order and skips unfinished ones', () => {
    const ctx = contextWith({ workouts: [workout('2', '2026-06-10'), workout('x', '2026-06-10', [], null), workout('1', '2026-06-10')] });
    expect(fitnessMetrics(ctx)['fitness.today']?.display).toBe('Session 2, Session 1');
    expect(workoutHeatmap(ctx).find((c) => c.date === '2026-06-10')?.label).toBe('2026-06-10: Session 2, Session 1');
  });

  it('keeps the top weight per exercise day, sorts dates and breaks ties by first appearance', () => {
    const ctx = contextWith({
      workouts: [
        workout('1', '2026-06-08', [['Row', 50], ['Press', 40], ['Row', 70], ['Curl', null]]),
        workout('2', '2026-06-01', [['Press', 30], ['Row', 60]]),
        workout('3', '2026-06-08', [['Row', 65], ['Squat', 90]]),
      ],
    });
    expect(exerciseTrends(ctx)).toMatchObject([
      { exercise: 'Row', series: [{ date: '2026-06-01', value: 60 }, { date: '2026-06-08', value: 70 }] },
      { exercise: 'Press', series: [{ date: '2026-06-01', value: 30 }, { date: '2026-06-08', value: 40 }] },
      { exercise: 'Squat', series: [{ date: '2026-06-08', value: 90 }] },
    ]);
  });

  it('averages same-day health samples but reports the last one listed as latest', () => {
    const ctx = contextWith({
      health: [sample('1', 'alpha', '2026-06-10', 30), sample('2', 'beta', '2026-06-10', 5), sample('3', 'alpha', '2026-06-09', 99), sample('4', 'alpha', '2026-06-10', 50)],
    });
    const [alpha, beta] = healthMetrics(ctx);
    expect(alpha).toMatchObject({ id: 'health.alpha', value: 50 });
    expect(alpha!.series!.slice(-2)).toEqual([{ date: '2026-06-09', value: 99 }, { date: '2026-06-10', value: 40 }]);
    expect(beta).toMatchObject({ id: 'health.beta', value: 5 });
  });
});
