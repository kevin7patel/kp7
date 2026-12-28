import { describe, expect, it } from 'vitest';
import { notionConfig } from '../config/notion.config';
import { CONCURRENCY, mapLimit, NotionApiError, NotionApiSource } from '../src/pipeline/sources/notionApi';
import { createNotionMock, GOALS_DS, PROJECTS_DS, TASKS_DS } from './fixtures/notionMock';

const NOW = new Date('2026-10-02T17:00:00.000Z');
const DAYS = { today: '2026-10-02', yesterday: '2026-10-01', tomorrow: '2026-10-03' };

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('mapLimit', () => {
  it('bounds concurrency and preserves input order when items finish out of order', async () => {
    const items = [0, 1, 2, 3, 4, 5, 6, 7, 8];
    let inFlight = 0;
    let peak = 0;

    const out = await mapLimit(items, CONCURRENCY, async (n) => {
      inFlight++;
      if (inFlight > peak) peak = inFlight;
      // Earlier items take longer than later items so resolutions arrive out of order.
      await delay((items.length - n) * 4);
      inFlight--;
      return n * 10;
    });

    expect(peak).toBe(CONCURRENCY);
    expect(out).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80]);
  });

  it('handles empty input and stops scheduling new items after a rejection', async () => {
    expect(await mapLimit([], CONCURRENCY, async (x) => x)).toEqual([]);

    const started: number[] = [];
    await expect(
      mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
        started.push(n);
        await delay(n === 1 ? 5 : 25);
        if (n === 1) throw new Error('boom');
        return n;
      }),
    ).rejects.toThrow('boom');
    expect(started.length).toBeLessThan(6);
  });
});

describe('NotionApiSource bounded concurrency & determinism', () => {
  it('runs independent reads concurrently, bounds peak in-flight requests, and is substantially faster than sequential', async () => {
    const RTT = 40;
    const mock = createNotionMock(DAYS);
    let inFlight = 0;
    let peak = 0;

    const delayedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      inFlight++;
      if (inFlight > peak) peak = inFlight;
      await delay(RTT);
      try {
        return await mock.fetchImpl(input, init);
      } finally {
        inFlight--;
      }
    }) as typeof fetch;

    const t0 = performance.now();
    const bundle = await new NotionApiSource('secret_test', () => NOW, delayedFetch).load();
    const elapsedMs = performance.now() - t0;

    // Sequential execution of 19 RTTs at 40ms/RTT takes ~760ms; parallel should finish well under half.
    const sequentialLowerBoundMs = 19 * RTT;
    expect(bundle.dataSources).toHaveLength(4);
    expect(bundle.documents).toHaveLength(5);
    expect(bundle.facts).toHaveLength(1);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(CONCURRENCY * 2 + 1);
    expect(elapsedMs).toBeLessThan(sequentialLowerBoundMs * 0.55);
  });

  it('produces 100% deterministic output ordering when mock responses resolve out of order', async () => {
    // Baseline with zero latency.
    const baselineMock = createNotionMock(DAYS);
    const baseline = await new NotionApiSource('secret_test', () => NOW, baselineMock.fetchImpl).load();

    // Reverse/jittered latency map so later configured DBs, later documents, and queries finish before earlier ones.
    const latencyFor = (url: string): number => {
      if (url.includes(TASKS_DS)) return url.endsWith('/query') ? 10 : 65;
      if (url.includes(PROJECTS_DS)) return url.endsWith('/query') ? 5 : 45;
      if (url.includes(GOALS_DS)) return 2;
      // Non-shared DBs: make Training & Progress fail faster than Meal Log.
      if (url.includes('4ff20876820c468f8e1c8b5ce430028c') || url.includes('d54e44a6')) return 55;
      if (url.includes('327983e6b19c43bebfd868335e0c6850') || url.includes('55cedb1b')) return 5;
      // Documents: reverse order delays so the last document resolves first.
      const docIdx = notionConfig.documents.findIndex((d) => url.includes(d.id));
      if (docIdx >= 0) return (notionConfig.documents.length - docIdx) * 12;
      // Watched pages & discovery.
      if (url.startsWith('/blocks/')) return 20;
      if (url === '/search') return 5;
      return 10;
    };

    const jitterMock = createNotionMock(DAYS);
    const jitterFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input).replace('https://api.notion.com/v1', '');
      await delay(latencyFor(url));
      return jitterMock.fetchImpl(input, init);
    }) as typeof fetch;

    const jittered = await new NotionApiSource('secret_test', () => NOW, jitterFetch).load();

    expect(jittered.dataSources.map((d) => d.title)).toEqual(baseline.dataSources.map((d) => d.title));
    expect(jittered.documents.map((d) => d.id)).toEqual(baseline.documents.map((d) => d.id));
    expect(jittered.facts).toEqual(baseline.facts);
    expect(jittered.errors).toEqual(baseline.errors);
    expect(jittered.unmapped).toEqual(baseline.unmapped);
    expect(jittered).toEqual(baseline);
  });

  it('rejects with 401 when any database request is unauthorized', async () => {
    const mock = createNotionMock(DAYS);
    const fetch401 = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes(GOALS_DS)) {
        return new Response(JSON.stringify({ code: 'unauthorized', message: 'API token is invalid.' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      return mock.fetchImpl(input, init);
    }) as typeof fetch;

    await expect(new NotionApiSource('bad_token', () => NOW, fetch401).load()).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
    });
  });

  it('rejects with required_source_failed when a required database is unshared', async () => {
    const mock = createNotionMock({ ...DAYS, projectsUnshared: true });
    let caught: unknown;
    try {
      await new NotionApiSource('secret_test', () => NOW, mock.fetchImpl).load();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(NotionApiError);
    expect((caught as NotionApiError & { required?: boolean }).required).toBe(true);
    expect((caught as NotionApiError).message).toMatch(/Projects/);
  });

  it('preserves healthy discovered sources and unmapped entries when another discovered source fails with 404', async () => {
    const mock = createNotionMock(DAYS);
    const fetchPartialDiscovery = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input).replace('https://api.notion.com/v1', '');
      if (url === '/search') {
        return new Response(
          JSON.stringify({
            results: [
              { object: 'data_source', id: 'ds-broken-workouts', title: [{ plain_text: 'Workouts' }], parent: { database_id: 'dbbroken' } },
              { object: 'data_source', id: 'ds-log', title: [{ plain_text: 'Daily Log' }], parent: { database_id: 'dblog' } },
              { object: 'data_source', id: 'ds-misc', title: [{ plain_text: 'Recipes' }], parent: { database_id: 'dbmisc' } },
            ],
            has_more: false,
            next_cursor: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.startsWith('/data_sources/ds-broken-workouts')) {
        return new Response(JSON.stringify({ code: 'object_not_found', message: 'Could not find data source.' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      return mock.fetchImpl(input, init);
    }) as typeof fetch;

    const bundle = await new NotionApiSource('secret_test', () => NOW, fetchPartialDiscovery).load();

    // Healthy discovered source ('Daily Log') and unmapped entry ('Recipes') are preserved.
    expect(bundle.dataSources.some((d) => d.origin === 'discovered' && d.title === 'Daily Log')).toBe(true);
    expect(bundle.unmapped).toEqual([{ id: 'ds-misc', title: 'Recipes' }]);
    // The failing discovered source is reported in errors without wiping out the rest of discovery.
    expect(bundle.errors.some((e) => e.includes('Workouts') && e.includes('404'))).toBe(true);
  });
});
