import { describe, expect, it } from 'vitest';
import { fetchDashboardResource, fetchHmac, shouldTryPlain } from '../src/app/data/dashboardFetch';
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
      needBackgroundHmac: true,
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

  it('fetches dashboard.enc.json when content.hmac changes and returns the new hmac', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.startsWith('data/content.hmac')) return textResponse(`${HMAC_B}\n`);
      if (url.startsWith('data/dashboard.enc.json')) return jsonResponse(MOCK_ENC);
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
      data: MOCK_ENC,
      fromCache: false,
      hmac: HMAC_B,
      needBackgroundHmac: false,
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
        needBackgroundHmac: false,
      });
    }
  });

  it('does not bind a new HMAC or trigger background HMAC when dashboard.enc.json comes from offline cache fallback', async () => {
    // Refresh scenario: content.hmac returns new HMAC_B online, but dashboard.enc.json falls back to SW cache (old payload).
    const refreshFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('data/content.hmac')) return textResponse(`${HMAC_B}\n`);
      if (url.startsWith('data/dashboard.enc.json')) return jsonResponse(MOCK_ENC, { 'x-kp7-from-cache': '1' });
      return textResponse('not found', 404);
    }) as typeof fetch;

    const refreshResult = await fetchDashboardResource(
      { mode: 'encrypted', hasPayload: true, lastHmac: HMAC_A },
      { hostname: 'kevin7patel.github.io', fetchImpl: refreshFetch },
    );

    expect(refreshResult).toEqual({
      kind: 'encrypted',
      data: MOCK_ENC,
      fromCache: true,
      hmac: null,
      needBackgroundHmac: false,
    });

    // Cold load scenario: dashboard.enc.json comes from SW offline cache -> do not trigger background fetchHmac().
    const coldFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('data/dashboard.enc.json')) return jsonResponse(MOCK_ENC, { 'x-kp7-from-cache': '1' });
      return textResponse('not found', 404);
    }) as typeof fetch;

    const coldResult = await fetchDashboardResource(
      { mode: null, hasPayload: false, lastHmac: null },
      { hostname: 'kevin7patel.github.io', fetchImpl: coldFetch },
    );

    expect(coldResult).toEqual({
      kind: 'encrypted',
      data: MOCK_ENC,
      fromCache: true,
      hmac: null,
      needBackgroundHmac: false,
    });
  });
});
