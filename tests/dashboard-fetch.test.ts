import { describe, expect, it } from 'vitest';
import { fetchDashboardResource, fetchHmac, newerHash, shouldTryPlain, type FetchStrategyState } from '../src/app/data/dashboardFetch';
import type { DashboardPayload, EncryptedEnvelope } from '../src/shared/types';

const HMAC_A = 'a'.repeat(64);
const HMAC_B = 'b'.repeat(64);

const MOCK_PLAIN = { version: 1, source: { kind: 'notion-api', capturedAt: '2026-10-08T12:00:00Z' } } as unknown as DashboardPayload;
const MOCK_ENC: EncryptedEnvelope = {
  v: 1,
  alg: 'AES-256-GCM',
  iv: 'AAAAAAAAAAAAAAAA',
  ct: 'BBBBBBBBBBBBBBBB',
  generatedAt: '2026-10-08T12:00:00Z',
};
const ENC_A: EncryptedEnvelope = { ...MOCK_ENC, contentHmac: HMAC_A };
const ENC_B: EncryptedEnvelope = { ...MOCK_ENC, ct: 'CCCCCCCCCCCCCCCC', contentHmac: HMAC_B };

function jsonResponse(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function textResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain', ...headers },
  });
}

describe('dashboard fetch strategy', () => {
  it('skips dashboard.json on .github.io cold load (1 request instead of 2)', async () => {
    expect(shouldTryPlain(null, 'kevin7patel.github.io')).toBe(false);

    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.startsWith('data/dashboard.enc.json')) return jsonResponse(MOCK_ENC);
      return textResponse('not found', 404);
    }) as typeof fetch;

    const result = await fetchDashboardResource(
      { mode: null, hasPayload: false, lastHmac: null },
      { hostname: 'kevin7patel.github.io', fetchImpl },
    );

    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(/^data\/dashboard\.enc\.json\?t=\d+$/);
    expect(result).toEqual({
      kind: 'encrypted',
      data: MOCK_ENC,
      fromCache: false,
      hmac: null,
    });
  });

  it('checks dashboard.json first on localhost / preview hosts, and skips it once encrypted mode is known', async () => {
    expect(shouldTryPlain(null, 'localhost')).toBe(true);
    expect(shouldTryPlain(null, '127.0.0.1')).toBe(true);
    expect(shouldTryPlain('encrypted', 'localhost')).toBe(false);

    const plainUrls: string[] = [];
    const plainFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      plainUrls.push(url);
      if (url.startsWith('data/dashboard.json')) return jsonResponse(MOCK_PLAIN);
      return textResponse('not found', 404);
    }) as typeof fetch;

    const plainResult = await fetchDashboardResource(
      { mode: null, hasPayload: false, lastHmac: null },
      { hostname: 'localhost', fetchImpl: plainFetch },
    );
    expect(plainUrls).toHaveLength(1);
    expect(plainUrls[0]).toMatch(/^data\/dashboard\.json\?t=\d+$/);
    expect(plainResult).toEqual({ kind: 'plain', data: MOCK_PLAIN, fromCache: false });

    const refreshUrls: string[] = [];
    const encRefreshFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      refreshUrls.push(url);
      if (url.startsWith('data/dashboard.enc.json')) return jsonResponse(MOCK_ENC);
      return textResponse('not found', 404);
    }) as typeof fetch;

    const encResult = await fetchDashboardResource(
      { mode: 'encrypted', hasPayload: true, lastHmac: null },
      { hostname: 'localhost', fetchImpl: encRefreshFetch },
    );
    expect(refreshUrls).toHaveLength(1);
    expect(refreshUrls[0]).toMatch(/^data\/dashboard\.enc\.json\?t=\d+$/);
    expect(encResult.kind).toBe('encrypted');
  });

  it('skips dashboard.enc.json when content.hmac is unchanged and propagates x-kp7-from-cache', async () => {
    const urls: string[] = [];
    const fetchOnline = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.startsWith('data/content.hmac')) return textResponse(`${HMAC_A.toUpperCase()}\n`);
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const onlineResult = await fetchDashboardResource(
      { mode: 'encrypted', hasPayload: true, lastHmac: HMAC_A },
      { hostname: 'kevin7patel.github.io', fetchImpl: fetchOnline },
    );
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(/^data\/content\.hmac\?t=\d+$/);
    expect(onlineResult).toEqual({ kind: 'unchanged', hmac: HMAC_A, fromCache: false });

    const cachedUrls: string[] = [];
    const fetchCached = (async (input: RequestInfo | URL) => {
      const url = String(input);
      cachedUrls.push(url);
      if (url.startsWith('data/content.hmac')) return textResponse(HMAC_A, 200, { 'x-kp7-from-cache': '1' });
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const cachedResult = await fetchDashboardResource(
      { mode: 'encrypted', hasPayload: true, lastHmac: HMAC_A },
      { hostname: 'kevin7patel.github.io', fetchImpl: fetchCached },
    );
    expect(cachedUrls).toHaveLength(1);
    expect(cachedResult).toEqual({ kind: 'unchanged', hmac: HMAC_A, fromCache: true });
  });

  it('fetches dashboard.enc.json when content.hmac changes and returns the hmac from the envelope', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.startsWith('data/content.hmac')) return textResponse(`${HMAC_B}\n`);
      if (url.startsWith('data/dashboard.enc.json')) return jsonResponse(ENC_B);
      return textResponse('not found', 404);
    }) as typeof fetch;

    const result = await fetchDashboardResource(
      { mode: 'encrypted', hasPayload: true, lastHmac: HMAC_A },
      { hostname: 'kevin7patel.github.io', fetchImpl },
    );

    expect(urls).toHaveLength(2);
    expect(urls[0]).toMatch(/^data\/content\.hmac\?t=\d+$/);
    expect(urls[1]).toMatch(/^data\/dashboard\.enc\.json\?t=\d+$/);
    expect(result).toEqual({
      kind: 'encrypted',
      data: ENC_B,
      fromCache: false,
      hmac: HMAC_B,
    });
  });

  it('falls back cleanly to dashboard.enc.json when content.hmac is 404, HTML, or throws', async () => {
    const cases: Array<{ name: string; hmacHandler: () => Response | Promise<Response> }> = [
      { name: '404', hmacHandler: () => textResponse('not found', 404) },
      { name: 'HTML SPA fallback', hmacHandler: () => new Response('<!doctype html><html></html>', { status: 200, headers: { 'content-type': 'text/html' } }) },
      { name: 'short non-hex', hmacHandler: () => textResponse('not-a-valid-hmac', 200) },
      { name: 'network error', hmacHandler: () => Promise.reject(new TypeError('Failed to fetch')) },
    ];

    for (const c of cases) {
      const urls: string[] = [];
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const url = String(input);
        urls.push(url);
        if (url.startsWith('data/content.hmac')) return c.hmacHandler();
        if (url.startsWith('data/dashboard.enc.json')) return jsonResponse(MOCK_ENC);
        return textResponse('not found', 404);
      }) as typeof fetch;

      expect(await fetchHmac(fetchImpl), c.name).toBeNull();
      urls.length = 0;

      const result = await fetchDashboardResource(
        { mode: 'encrypted', hasPayload: true, lastHmac: HMAC_A },
        { hostname: 'kevin7patel.github.io', fetchImpl },
      );

      expect(urls, c.name).toHaveLength(2);
      expect(urls[0], c.name).toMatch(/^data\/content\.hmac\?t=\d+$/);
      expect(urls[1], c.name).toMatch(/^data\/dashboard\.enc\.json\?t=\d+$/);
      expect(result, c.name).toEqual({
        kind: 'encrypted',
        data: MOCK_ENC,
        fromCache: false,
        hmac: null,
      });
    }
  });

  it('validates the envelope hash like content.hmac, and treats a missing or malformed one as unknown', async () => {
    const cases: Array<[unknown, string | null]> = [
      [undefined, null],
      [null, null],
      [42, null],
      ['not-a-hash', null],
      [HMAC_A.toUpperCase(), HMAC_A],
    ];
    for (const [contentHmac, expected] of cases) {
      const tab = openTab({ hash: HMAC_A, enc: { ...MOCK_ENC, contentHmac } as EncryptedEnvelope });
      expect(await tab.load(), String(contentHmac)).toMatchObject({ kind: 'encrypted', hmac: expected });
    }
  });
});

/** One tab against a mutable fake site, carrying state between loads the way useDashboard does. */
function openTab(site: { hash: string; enc: EncryptedEnvelope; hashOffline?: boolean; encOffline?: boolean }) {
  const state: FetchStrategyState = { mode: null, hasPayload: false, lastHmac: null };
  const tab = {
    site,
    shown: null as EncryptedEnvelope | null,
    urls: [] as string[],
    async load() {
      tab.urls = [];
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const path = String(input).replace(/\?.*/, '');
        tab.urls.push(path);
        const cached = (offline?: boolean): Record<string, string> => (offline ? { 'x-kp7-from-cache': '1' } : {});
        if (path === 'data/content.hmac') return textResponse(site.hash, 200, cached(site.hashOffline));
        return jsonResponse(site.enc, cached(site.encOffline));
      }) as typeof fetch;
      const res = await fetchDashboardResource(state, { hostname: 'kevin7patel.github.io', fetchImpl });
      if (res.kind === 'encrypted') {
        tab.shown = res.data;
        Object.assign(state, { mode: 'encrypted', hasPayload: true, lastHmac: res.hmac });
      }
      return res;
    },
  };
  return tab;
}

const HASH_ONLY = ['data/content.hmac'];
const HASH_AND_ENC = ['data/content.hmac', 'data/dashboard.enc.json'];

describe('content hash stays bound to its own payload', () => {
  it('first load of an old envelope beside a new hash recovers on the next refresh', async () => {
    const tab = openTab({ hash: HMAC_B, enc: ENC_A });
    await tab.load();
    expect(tab.urls).toEqual(['data/dashboard.enc.json']);

    tab.site.enc = ENC_B;
    expect((await tab.load()).kind).toBe('encrypted');
    expect(tab.shown).toEqual(ENC_B);

    expect(await tab.load()).toEqual({ kind: 'unchanged', hmac: HMAC_B, fromCache: false });
    expect(tab.urls).toEqual(HASH_ONLY);
  });

  it('a refresh that sees a new hash but an old envelope keeps retrying until the envelope arrives', async () => {
    const tab = openTab({ hash: HMAC_A, enc: ENC_A });
    await tab.load();

    tab.site.hash = HMAC_B;
    for (let i = 0; i < 2; i++) {
      expect(await tab.load()).toMatchObject({ kind: 'encrypted', hmac: HMAC_A });
      expect(tab.urls).toEqual(HASH_AND_ENC);
    }

    tab.site.enc = ENC_B;
    await tab.load();
    expect(tab.shown).toEqual(ENC_B);
    expect((await tab.load()).kind).toBe('unchanged');
  });

  it('downloads in full on every refresh while the published envelope has no hash', async () => {
    const tab = openTab({ hash: HMAC_A, enc: MOCK_ENC });
    await tab.load();
    for (let i = 0; i < 2; i++) {
      expect(await tab.load()).toMatchObject({ kind: 'encrypted', hmac: null });
      expect(tab.urls).toEqual(['data/dashboard.enc.json']);
    }
  });

  it('keeps the hash of a cached envelope, stays offline, then recovers after reconnecting', async () => {
    const tab = openTab({ hash: HMAC_A, enc: ENC_A, hashOffline: true, encOffline: true });
    expect(await tab.load()).toMatchObject({ kind: 'encrypted', hmac: HMAC_A, fromCache: true });
    expect(await tab.load()).toEqual({ kind: 'unchanged', hmac: HMAC_A, fromCache: true });

    // Reconnected, content unchanged: the 64-byte check alone clears offline.
    tab.site.hashOffline = false;
    expect(await tab.load()).toEqual({ kind: 'unchanged', hmac: HMAC_A, fromCache: false });

    // New content, but the envelope request still falls back to the cache: still offline, not bound to the new hash.
    tab.site.hash = HMAC_B;
    expect(await tab.load()).toMatchObject({ kind: 'encrypted', hmac: HMAC_A, fromCache: true });

    tab.site.enc = ENC_B;
    tab.site.encOffline = false;
    expect(await tab.load()).toMatchObject({ kind: 'encrypted', hmac: HMAC_B, fromCache: false });
    expect(tab.shown).toEqual(ENC_B);
  });
});

describe('hash check between refreshes', () => {
  const answer = (res: () => Response) => (async () => res()) as unknown as typeof fetch;

  it('reports only a different hash that came from the network', async () => {
    expect(await newerHash(HMAC_A, answer(() => textResponse(`${HMAC_B}\n`)))).toBe(HMAC_B);
    expect(await newerHash(HMAC_A, answer(() => textResponse(HMAC_A.toUpperCase())))).toBeNull();
    expect(await newerHash(HMAC_A, answer(() => textResponse(HMAC_B, 200, { 'x-kp7-from-cache': '1' })))).toBeNull();
    expect(await newerHash(HMAC_A, answer(() => textResponse('<h1>404</h1>', 404)))).toBeNull();
    expect(await newerHash(HMAC_A, answer(() => textResponse('<h1>login</h1>')))).toBeNull();
    expect(await newerHash(HMAC_A, answer(() => { throw new TypeError('offline'); }))).toBeNull();
  });
});
