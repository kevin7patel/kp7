/**
 * Notion REST adapter — the production source. Read-only: it only issues GET
 * requests and POST /query + /search (which are reads). It never writes to Notion.
 *
 * Uses the data-source API (2025-09-03) and falls back to 2022-06-28 database
 * endpoints if a workspace/database does not support data sources.
 */
import { notionConfig, type EntityKind } from '../../../config/notion.config';
import type { DocRef, Fact } from '../../shared/types';
import { readPlainText } from './notionProps';
import { compactId, notionUrl, type NotionPropertySchema, type NotionValue, type RawBundle, type RawDataSource, type RawRow, type SourceAdapter } from './types';

const BASE = 'https://api.notion.com/v1';
const LEGACY_VERSION = '2022-06-28';
export const CONCURRENCY = 3;

/** Run an async mapper over `items` with bounded concurrency, preserving input order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.max(1, Math.min(limit, items.length));
  let nextIndex = 0;
  let failed = false;

  async function worker(): Promise<void> {
    while (!failed && nextIndex < items.length) {
      const idx = nextIndex++;
      try {
        results[idx] = await fn(items[idx]!);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export class NotionApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type Fetch = typeof fetch;

interface NotionPage {
  object: 'page';
  id: string;
  url?: string;
  created_time?: string;
  last_edited_time?: string;
  in_trash?: boolean;
  archived?: boolean;
  properties: Record<string, NotionValue>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class NotionClient {
  private readonly token: string;
  private readonly fetchImpl: Fetch;
  private readonly version: string;

  constructor(
    token: string,
    fetchImpl: Fetch = fetch,
    version: string = notionConfig.apiVersion,
  ) {
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.version = version;
  }

  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, version = this.version): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(`${BASE}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Notion-Version': version,
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.ok) return (await res.json()) as T;
      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < 4) {
        const retryAfter = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt);
        continue;
      }
      let code = 'http_error';
      let message = `${res.status} ${res.statusText}`;
      try {
        const err = (await res.json()) as { code?: string; message?: string };
        code = err.code ?? code;
        message = err.message ?? message;
      } catch {
        /* non-JSON error body */
      }
      throw new NotionApiError(message, res.status, code);
    }
  }
}

function schemaFrom(properties: Record<string, NotionPropertySchema & { id?: string }>): Record<string, NotionPropertySchema> {
  const out: Record<string, NotionPropertySchema> = {};
  for (const [name, p] of Object.entries(properties)) {
    out[name] = { name, type: p.type, status: p.status, select: p.select, multi_select: p.multi_select };
  }
  return out;
}

function toRow(page: NotionPage): RawRow {
  return {
    id: page.id,
    url: page.url ?? notionUrl(page.id),
    createdAt: page.created_time ?? null,
    lastEditedAt: page.last_edited_time ?? null,
    properties: page.properties,
    parentTitle: null,
  };
}

export class NotionApiSource implements SourceAdapter {
  readonly kind = 'notion-api' as const;
  private readonly client: NotionClient;
  private readonly now: () => Date;

  constructor(
    token: string,
    now: () => Date = () => new Date(),
    fetchImpl: Fetch = fetch,
  ) {
    this.now = now;
    this.client = new NotionClient(token, fetchImpl);
  }

  private async queryAll(path: string, version?: string): Promise<NotionPage[]> {
    const pages: NotionPage[] = [];
    let cursor: string | undefined;
    do {
      const res = await this.client.request<{ results: NotionPage[]; has_more: boolean; next_cursor: string | null }>(
        'POST',
        path,
        { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) },
        version,
      );
      pages.push(...res.results.filter((p) => p.object === 'page' && !p.in_trash && !p.archived));
      cursor = res.has_more && res.next_cursor ? res.next_cursor : undefined;
    } while (cursor);
    return pages;
  }

  /** Query a known data source directly (no database lookup needed). */
  private async loadDataSource(databaseId: string, dataSourceId: string, name: string, entity: EntityKind): Promise<RawDataSource> {
    const [meta, pages] = await Promise.all([
      this.client.request<{ properties: Record<string, NotionPropertySchema> }>('GET', `/data_sources/${dataSourceId}`),
      this.queryAll(`/data_sources/${dataSourceId}/query`),
    ]);
    return { databaseId, dataSourceId, title: name, entity, schema: schemaFrom(meta.properties), rows: pages.map(toRow) };
  }

  /** Load one configured database (all of its data sources). */
  private async loadDatabase(databaseId: string, name: string, entity: EntityKind): Promise<RawDataSource[]> {
    const db = await this.client.request<{
      title?: unknown;
      data_sources?: { id: string; name: string }[];
      properties?: Record<string, NotionPropertySchema>;
    }>('GET', `/databases/${databaseId}`);

    if (db.data_sources?.length) {
      const dataSources = db.data_sources;
      return mapLimit(dataSources, CONCURRENCY, (ds) => {
        const title = dataSources.length > 1 ? `${name} · ${ds.name}` : name;
        return this.loadDataSource(databaseId, ds.id, title, entity);
      });
    }

    // Legacy single-source database endpoint.
    const [legacy, pages] = await Promise.all([
      this.client.request<{ properties: Record<string, NotionPropertySchema> }>('GET', `/databases/${databaseId}`, undefined, LEGACY_VERSION),
      this.queryAll(`/databases/${databaseId}/query`, LEGACY_VERSION),
    ]);
    return [{ databaseId, dataSourceId: null, title: name, entity, schema: schemaFrom(legacy.properties), rows: pages.map(toRow) }];
  }

  private async discover(): Promise<{ id: string; databaseId: string; title: string }[]> {
    const found: { id: string; databaseId: string; title: string }[] = [];
    let cursor: string | undefined;
    do {
      const res = await this.client.request<{
        results: { object: string; id: string; title?: unknown; parent?: { database_id?: string } }[];
        has_more: boolean;
        next_cursor: string | null;
      }>('POST', '/search', { filter: { property: 'object', value: 'data_source' }, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
      for (const r of res.results) {
        if (r.object !== 'data_source') continue;
        found.push({ id: r.id, databaseId: r.parent?.database_id ?? r.id, title: readPlainText(r.title) || 'Untitled' });
      }
      cursor = res.has_more && res.next_cursor ? res.next_cursor : undefined;
    } while (cursor);
    return found;
  }

  private async readFacts(): Promise<Fact[]> {
    const results = await mapLimit(notionConfig.watchedPages, CONCURRENCY, async (w): Promise<Fact | null> => {
      try {
        const res = await this.client.request<{ results: { type: string; [k: string]: unknown }[] }>('GET', `/blocks/${w.id}/children?page_size=100`);
        for (const block of res.results) {
          const body = block[block.type] as { rich_text?: unknown } | undefined;
          const text = readPlainText(body?.rich_text).trim();
          if (text && w.match.test(text)) {
            return {
              id: `watch-${w.id}`,
              category: w.category as Fact['category'],
              label: w.label,
              text,
              sourceTitle: w.title,
              sourceUrl: notionUrl(w.id),
              capturedAt: this.now().toISOString(),
            };
          }
        }
      } catch {
        /* page not shared with the integration — reported via the Sources map */
      }
      return null;
    });
    return results.filter((f): f is Fact => f !== null);
  }

  private readDocuments(): DocRef[] {
    return notionConfig.documents.map((d) => ({
      id: d.id,
      title: d.title,
      url: notionUrl(d.id),
      kind: d.kind as DocRef['kind'],
    }));
  }

  async load(): Promise<RawBundle> {
    const capturedAt = this.now().toISOString();
    const errors: string[] = [];
    const dataSources: RawDataSource[] = [];
    const configuredIds = new Set(notionConfig.databases.map((d) => compactId(d.id)));

    const activeConfigured = notionConfig.databases.filter((db) => db.entity !== 'ignore');

    const configuredResults = await mapLimit(activeConfigured, CONCURRENCY, async (db): Promise<{ sources: RawDataSource[]; error?: string }> => {
      try {
        let loaded: RawDataSource[] | null = null;
        if (db.dataSourceId) {
          try {
            loaded = [await this.loadDataSource(db.id, db.dataSourceId, db.name, db.entity)];
          } catch (e) {
            // Data-source endpoint unsupported or id stale → fall back to the database path.
            if ((e as NotionApiError).status === 401) throw e;
          }
        }
        return { sources: loaded ?? (await this.loadDatabase(db.id, db.name, db.entity)) };
      } catch (e) {
        const err = e as NotionApiError;
        // A bad token, or a failing required source, fails the sync so the last good payload stays live.
        if (err.status === 401) throw err;
        const msg = `${db.name}: ${err.status === 404 ? 'not shared with the integration (404)' : err.message}`;
        if (db.required) throw Object.assign(new NotionApiError(msg, err.status ?? 0, err.code ?? 'required_source_failed'), { required: true, database: db.name });
        return { sources: [], error: msg };
      }
    });

    for (const res of configuredResults) {
      dataSources.push(...res.sources);
      if (res.error) errors.push(res.error);
    }
    for (const ds of dataSources) configuredIds.add(compactId(ds.dataSourceId ?? ds.databaseId));

    const discoverAndLoad = async (): Promise<{ sources: RawDataSource[]; errors: string[] }> => {
      if (!notionConfig.autoDiscover) return { sources: [], errors: [] };
      let discovered: { id: string; databaseId: string; title: string }[];
      try {
        discovered = await this.discover();
      } catch (e) {
        if ((e as NotionApiError).status === 401) throw e;
        return { sources: [], errors: [`Discovery skipped: ${(e as Error).message}`] };
      }

      const matched: { ds: { id: string; databaseId: string; title: string }; entity: EntityKind }[] = [];
      for (const ds of discovered) {
        if (configuredIds.has(compactId(ds.databaseId)) || configuredIds.has(compactId(ds.id))) continue;
        const rule = notionConfig.classifyByTitle.find((r) => r.match.test(ds.title));
        if (!rule) continue;
        matched.push({ ds, entity: rule.entity });
      }

      const loaded = await mapLimit(matched, CONCURRENCY, async ({ ds, entity }): Promise<{ source?: RawDataSource; error?: string }> => {
        try {
          return { source: await this.loadDataSource(ds.databaseId, ds.id, ds.title, entity) };
        } catch (e) {
          const err = e as NotionApiError;
          if (err.status === 401) throw err;
          const msg = `${ds.title}: ${err.status === 404 ? 'not shared with the integration (404)' : err.message}`;
          return { error: msg };
        }
      });

      const sources: RawDataSource[] = [];
      const discoveryErrors: string[] = [];
      for (const res of loaded) {
        if (res.source) sources.push(res.source);
        if (res.error) discoveryErrors.push(res.error);
      }
      return { sources, errors: discoveryErrors };
    };

    const [discoveredResult, facts] = await Promise.all([discoverAndLoad(), this.readFacts()]);
    const documents = this.readDocuments();

    dataSources.push(...discoveredResult.sources);
    errors.push(...discoveredResult.errors);

    return {
      source: {
        kind: 'notion-api',
        label: 'Notion API (integration token)',
        capturedAt,
        coverage: errors.length ? 'partial' : 'full',
        notes: errors.length ? ['Some databases could not be read — see Sources.'] : [],
      },
      dataSources,
      documents,
      facts,
      errors,
    };
  }
}
