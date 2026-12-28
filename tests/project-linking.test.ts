import { describe, expect, it } from 'vitest';
import { normalize } from '../src/pipeline/normalize';
import type { RawBundle, RawDataSource, RawRow } from '../src/pipeline/sources/types';

// Invented ids and rows only.
const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const C = 'cccccccc-3333-4333-8333-333333333333';
const EMPTY = 'dddddddd-4444-4444-8444-444444444444';
const bare = (id: string) => id.replace(/-/g, '');

const row = (id: string, properties: RawRow['properties']): RawRow => ({ id, properties, url: null, parentTitle: null, createdAt: null, lastEditedAt: null });
const title = (value: string) => ({ type: 'title', title: [{ plain_text: value }] });
const task = (id: string, done: boolean, projectIds: string[]) =>
  row(id, { Name: title(id), Done: { type: 'checkbox', checkbox: done }, Project: { type: 'relation', relation: projectIds.map((pid) => ({ id: pid })) } });
const source = (entity: RawDataSource['entity'], types: Record<string, string>, rows: RawRow[]): RawDataSource => ({
  databaseId: `invented-${entity}`, dataSourceId: null, title: entity, entity, origin: 'configured', rows,
  schema: Object.fromEntries(Object.entries(types).map(([name, type]) => [name, { name, type }])),
});

function link(projectIds: string[], tasks: RawRow[]) {
  const bundle: RawBundle = {
    source: { kind: 'notion-api', label: 'Invented test records', capturedAt: '2026-10-02T17:00:00Z', coverage: 'full', notes: [] },
    dataSources: [
      source('task', { Name: 'title', Done: 'checkbox', Project: 'relation' }, tasks),
      source('project', { Name: 'title' }, projectIds.map((id) => row(id, { Name: title('Invented project') }))),
    ],
    documents: [], facts: [], unmapped: [], errors: [],
  };
  return normalize(bundle, 'America/Chicago').entities.projects.map((p) => p.linkedTasks);
}

describe('linked-task completion per project', () => {
  it('matches ids with or without dashes on either side', () => {
    expect(link([A, bare(B)], [task('t1', true, [bare(A)]), task('t2', false, [A]), task('t3', true, [B])])).toEqual([
      { total: 2, done: 1 },
      { total: 1, done: 1 },
    ]);
  });

  it('counts a task once per project when its relation repeats', () => {
    expect(link([A], [task('t1', true, [A, bare(A), A]), task('t2', false, [A, A])])).toEqual([{ total: 2, done: 1 }]);
  });

  it('counts a task toward every project it links to and leaves unlinked projects null', () => {
    expect(link([A, B, C, EMPTY], [task('t1', true, [A, B]), task('t2', false, [B, C]), task('t3', true, []), task('t4', true, ['unknown-project'])])).toEqual([
      { total: 1, done: 1 },
      { total: 2, done: 1 },
      { total: 1, done: 0 },
      null,
    ]);
  });

  it('leaves every project null when no task has a project relation', () => {
    expect(link([A, B], [task('t1', true, []), task('t2', false, [])])).toEqual([null, null]);
  });
});
