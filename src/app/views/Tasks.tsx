import { memo, useMemo, useState } from 'react';
import { areaLabel } from '../../shared/areas';
import { dayKey } from '../../shared/dates';
import type { StatusGroup, Task } from '../../shared/types';
import type { DashboardModel } from '../../metrics';
import { areaCounts, isOpen, openTasks, priorityCounts, statusCounts } from '../../metrics/tasks';
import type { AreaFilter } from '../App';
import { HBars } from '../components/charts';
import { Card, EmptyState, Seg, StatTile, TaskRow } from '../components/ui';
import { DOMAIN_COLOR, shortDay } from '../format';
import { AreaSeg } from './Today';

type StatusFilter = 'open' | 'waiting' | 'blocked' | 'done' | 'all';

const ListRow = memo(TaskRow);

function appendTask(groups: Map<string, Task[]>, key: string, task: Task) {
  const group = groups.get(key);
  if (group) group.push(task);
  else groups.set(key, [task]);
}

/** Parent rows followed by their sub-tasks (recursively), so hierarchy reads naturally. */
function withChildren(tasks: Task[]): Task[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const byTitle = new Map<string, Task>();
  for (const t of tasks) {
    if (!byTitle.has(t.title)) byTitle.set(t.title, t);
  }
  const children = new Map<string, Task[]>();
  const tops: Task[] = [];
  for (const t of tasks) {
    const parent =
      (t.parentId && t.parentId !== t.id ? byId.get(t.parentId) : undefined) ??
      (!t.parentId && t.parentTitle && t.parentTitle !== t.title ? byTitle.get(t.parentTitle) : undefined);
    if (parent) appendTask(children, parent.id, t);
    else tops.push(t);
  }
  const out: Task[] = [];
  const visited = new Set<string>();
  const visit = (t: Task) => {
    if (visited.has(t.id)) return;
    visited.add(t.id);
    out.push(t);
    for (const c of children.get(t.id) ?? []) visit(c);
  };
  for (const t of tops) visit(t);
  for (const t of tasks) visit(t);
  return out;
}

function matches(t: Task, f: StatusFilter): boolean {
  const g: StatusGroup | null = t.statusGroup;
  if (f === 'all') return true;
  if (f === 'open') return isOpen(t);
  if (f === 'waiting') return g === 'waiting' || t.waitingOnKevin === true;
  if (f === 'blocked') return g === 'blocked' || t.blocked === true;
  return g === 'done';
}

export function Tasks({ model, area, setArea }: { model: DashboardModel; area: AreaFilter; setArea: (a: AreaFilter) => void }) {
  const { ctx } = model;
  const statusOk = model.capabilities.status;
  const [filter, setFilter] = useState<StatusFilter>(statusOk ? 'open' : 'all');
  const [q, setQ] = useState('');
  const effective = statusOk ? filter : 'all';

  const groups = useMemo(() => {
    const list = ctx.e.tasks.filter((t) => matches(t, effective) && (!q || `${t.title} ${t.parentTitle ?? ''}`.toLowerCase().includes(q.toLowerCase())));
    const byArea = new Map<string, Task[]>();
    for (const t of list) appendTask(byArea, t.area, t);
    return [...byArea.entries()]
      .map(([a, ts]) => ({ area: a, tasks: withChildren(ts.sort((x, y) => (x.due ?? '9').localeCompare(y.due ?? '9') || x.title.localeCompare(y.title))) }))
      .sort((a, b) => b.tasks.length - a.tasks.length);
  }, [ctx.e.tasks, effective, q]);

  const shown = groups.reduce((a, g) => a + g.tasks.length, 0);
  const open = useMemo(() => (statusOk ? openTasks(ctx) : []), [ctx, statusOk]);
  const base = statusOk ? open : ctx.e.tasks.filter((t) => !t.parentTitle);
  const areaRows = areaCounts(base).map((a) => ({ label: areaLabel(a.area), value: a.count }));
  const derivedArea = ctx.taskFields.area === 'derived';

  return (
    <>
      <div className="hero page">
        <div>
          <h2>Tasks</h2>
          <p>
            {statusOk
              ? model.metrics['tasks.done7d']!.quality !== 'missing'
                ? `${model.metrics['tasks.open']!.value} open · ${model.metrics['tasks.done7d']!.value} completed this week`
                : `${model.metrics['tasks.open']!.value} open · ${model.metrics['tasks.doneNow']!.value ?? 0} marked done`
              : `${ctx.e.tasks.length} records from Notion (titles only)`}
          </p>
        </div>
        <div className="hero-controls">
          <AreaSeg area={area} setArea={setArea} />
        </div>
      </div>

      <div className="grid">
        <StatTile m={model.metrics['tasks.open']!} color={DOMAIN_COLOR.tasks} icon="tasks" compact className="span-3 m-half" />
        <StatTile m={model.metrics['tasks.waitingOnKevin']!} color="var(--warn)" icon="waiting" compact className="span-3 m-half" />
        <StatTile m={model.metrics['tasks.inProgress']!} color="var(--accent)" icon="bolt" compact className="span-3 m-half" />
        <StatTile m={model.metrics['tasks.doneNow']!.quality !== 'missing' ? model.metrics['tasks.doneNow']! : model.metrics['tasks.records']!} color="var(--good)" icon="check" compact className="span-3 m-half" />
      </div>

      <div className="grid">
        <Card
          className="span-8"
          title={`${shown} ${effective === 'all' ? 'tasks' : effective}`}
          icon="tasks"
          right={
            statusOk ? (
              <Seg
                label="Status filter"
                value={filter}
                onChange={setFilter}
                options={[
                  { value: 'open', label: 'Open' },
                  { value: 'waiting', label: 'Waiting' },
                  { value: 'blocked', label: 'Blocked' },
                  { value: 'done', label: 'Done' },
                  { value: 'all', label: 'All' },
                ]}
              />
            ) : undefined
          }
        >
          <input className="input" type="search" placeholder="Search tasks" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search tasks" style={{ marginBottom: 10 }} />
          {!statusOk && (
            <div style={{ marginBottom: 12 }}>
              <EmptyState title="Status, due date and priority aren’t readable yet" icon="info">
                Showing every task record as a title. Open/done filters, due dates and priorities appear once the Notion token is connected. Sub-tasks are shown under their parent.
              </EmptyState>
            </div>
          )}
          {groups.length === 0 && <EmptyState title="No tasks match" icon="check" />}
          {groups.map((g) => (
            <div key={g.area} style={{ marginTop: 8 }}>
              <div className="eyebrow" style={{ margin: '10px 0 2px' }}>
                {areaLabel(g.area)} · {g.tasks.length}
              </div>
              <div className="list">
                {g.tasks.map((t) => (
                  <ListRow key={t.id} t={t} today={ctx.today} tz={ctx.tz} showArea={false} reason={t.nextAction ? `Next: ${t.nextAction}` : undefined} />
                ))}
              </div>
            </div>
          ))}
        </Card>

        <div className="span-4 stack">
          {statusOk && (
            <Card title="Active by status" icon="tasks" hint={`${open.length} active`}>
              <HBars rows={statusCounts(open).map((r) => ({ label: r.label, value: r.count }))} color={DOMAIN_COLOR.tasks} label="Active tasks by status" />
            </Card>
          )}
          {ctx.taskFields.priority === 'notion' && (
            <Card title="Active by priority" icon="flag">
              <HBars rows={priorityCounts(open).map((r) => ({ label: r.label, value: r.count }))} color={DOMAIN_COLOR.tasks} label="Active tasks by priority" />
            </Card>
          )}
          <Card title={statusOk ? 'Active by area' : 'Tasks by area'} hint={derivedArea ? 'derived from titles' : 'Notion Area · empty = unclassified'} icon="progress">
            <HBars rows={areaRows} color={DOMAIN_COLOR.tasks} label="Tasks by area" />
          </Card>
          <Card title="Upcoming · 7 days" icon="calendar">
            {model.upcoming.length ? (
              <div className="list">
                {model.upcoming.slice(0, 8).map((t) => (
                  <TaskRow key={t.id} t={t} today={ctx.today} tz={ctx.tz} showStatus={false} />
                ))}
              </div>
            ) : (
              <EmptyState title={model.capabilities.due ? 'Nothing due in the next 7 days' : 'Needs due dates'} icon="calendar" />
            )}
          </Card>
          <Card title="Recently completed" icon="check">
            {model.recentDone.length ? (
              <div className="list">
                {model.recentDone.map((t) => (
                  <TaskRow key={t.id} t={t} today={ctx.today} tz={ctx.tz} showStatus={false} reason={t.completedAt ? `done ${shortDay(dayKey(t.completedAt, ctx.tz))}` : undefined} />
                ))}
              </div>
            ) : (
              <EmptyState title={!statusOk ? 'Needs task status' : ctx.taskFields.completedAt === 'notion' ? 'No completions yet' : 'Completion dates not tracked'} icon="check">
                {statusOk && ctx.taskFields.completedAt !== 'notion' ? model.metrics['tasks.done7d']!.note : undefined}
              </EmptyState>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}
