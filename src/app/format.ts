import { addDays, dayKey, isDateOnly } from '../shared/dates';
import type { StatusGroup, Task } from '../shared/types';

export function fmtNum(v: number, unit?: string | null): string {
  const abs = Math.abs(v);
  const s = abs >= 10_000 ? `${(v / 1000).toFixed(abs >= 100_000 ? 0 : 1)}K` : Number.isInteger(v) ? v.toLocaleString() : v.toLocaleString(undefined, { maximumFractionDigits: 1 });
  return unit ? `${s} ${unit}` : s;
}

export function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function fmtDay(key: string): string {
  return new Date(`${key}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/** "Oct 14" for a date or datetime string (calendar day as written in Notion). */
export function shortDay(value: string): string {
  return new Date(`${value.slice(0, 10)}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

// Reuse the formatters across rows, keeping timed labels in the dashboard's time zone.
const dueDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const dueTimes = new Map<string, Intl.DateTimeFormat>();

export function dueLabel(t: Task, today: string, tz: string): string | null {
  if (!t.due) return null;
  const day = dayKey(t.due, tz);
  let base: string;
  if (day === today) base = 'Today';
  else if (day === addDays(today, -1)) base = 'Yesterday';
  else if (day === addDays(today, 1)) base = 'Tomorrow';
  else {
    const date = new Date(`${day}T12:00:00Z`);
    // Intl.format throws for invalid dates, unlike Date.toLocaleDateString.
    base = Number.isNaN(date.getTime()) ? date.toString() : dueDate.format(date);
  }
  if (isDateOnly(t.due)) return base;
  let time = dueTimes.get(tz);
  if (!time) {
    time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone: tz });
    dueTimes.set(tz, time);
  }
  return `${base} ${time.format(new Date(t.due))}`;
}

export const STATUS_META: Record<StatusGroup, { label: string; color: string }> = {
  todo: { label: 'To do', color: 'var(--text-3)' },
  in_progress: { label: 'In progress', color: 'var(--accent)' },
  waiting: { label: 'Waiting', color: 'var(--warn)' },
  blocked: { label: 'Blocked', color: 'var(--critical)' },
  done: { label: 'Done', color: 'var(--good)' },
};

export function greeting(now: Date): string {
  const h = now.getHours();
  return h < 5 ? 'Late night' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}

export const DOMAIN_COLOR = {
  tasks: 'var(--c-tasks)',
  fitness: 'var(--c-fitness)',
  nutrition: 'var(--c-nutrition)',
  goals: 'var(--c-goals)',
  habits: 'var(--c-habits)',
  health: 'var(--c-health)',
} as const;
