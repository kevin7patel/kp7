import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { notionConfig } from '../config/notion.config';
import { runPipeline } from '../src/pipeline/run';
import { NotionApiSource } from '../src/pipeline/sources/notionApi';
import { generateKey } from '../src/shared/crypto';
import { createNotionMock } from './fixtures/notionMock';

const NOW = new Date('2026-10-02T17:00:00.000Z');
const DAYS = { today: '2026-10-02', yesterday: '2026-10-01', tomorrow: '2026-10-03' };

describe('NotionApiSource static hub documents', () => {
  it('issues zero GET /pages/ requests and maps all configured documents from config', async () => {
    const mock = createNotionMock(DAYS);
    const adapter = new NotionApiSource('secret_test', () => NOW, mock.fetchImpl);
    const bundle = await adapter.load();

    const pageCalls = mock.calls.filter((c) => c.startsWith('GET /pages/'));
    expect(pageCalls).toEqual([]);
    expect(mock.calls).toHaveLength(17);

    expect(bundle.documents).toHaveLength(notionConfig.documents.length);
    expect(bundle.documents).toEqual(
      notionConfig.documents.map((d) => ({
        id: d.id,
        title: d.title,
        url: `https://www.notion.so/${d.id.replace(/-/g, '')}`,
        path: null,
        lastEditedAt: null,
        kind: d.kind,
      })),
    );
  });

  it('keeps content.hmac identical across runs with no volatile hub-page timestamps', async () => {
    const key = generateKey();
    const outDir = await mkdtemp(join(tmpdir(), 'kp7-docs-'));

    const mock1 = createNotionMock(DAYS);
    const first = await runPipeline({
      source: 'auto',
      outDir,
      publish: true,
      now: NOW,
      key,
      snapshotFile: '',
      adapter: new NotionApiSource('secret_test', () => NOW, mock1.fetchImpl),
    });
    expect(first.ok).toBe(true);
    expect(first.changed).toBe(true);
    const hmac1 = (await readFile(join(outDir, 'publish', 'content.hmac'), 'utf8')).trim();

    const later = new Date(NOW.getTime() + 30 * 60_000);
    const mock2 = createNotionMock(DAYS);
    const second = await runPipeline({
      source: 'auto',
      outDir,
      publish: true,
      now: later,
      key,
      snapshotFile: '',
      adapter: new NotionApiSource('secret_test', () => later, mock2.fetchImpl),
    });
    expect(second.ok).toBe(true);
    expect(second.changed).toBe(false);
    const hmac2 = (await readFile(join(outDir, 'publish', 'content.hmac'), 'utf8')).trim();

    expect(hmac2).toBe(hmac1);
    expect(mock1.calls.filter((c) => c.startsWith('GET /pages/'))).toEqual([]);
    expect(mock2.calls.filter((c) => c.startsWith('GET /pages/'))).toEqual([]);
  });
});
