/**
 * Pure dashboard fetch strategy:
 * - Skips the guaranteed 404 to data/dashboard.json on GitHub Pages (*.github.io)
 *   and on refreshes once encrypted mode is known.
 * - On encrypted refreshes, checks the tiny 64-byte data/content.hmac before
 *   re-downloading and decrypting the full data/dashboard.enc.json.
 * - The hash remembered for a payload is only ever the one inside its own envelope:
 *   content.hmac is a separate request and may describe a different deploy.
 */
import type { DashboardPayload, EncryptedEnvelope } from '../../shared/types';

const DATA_BASE = 'data/';
const HMAC_RE = /^[0-9a-f]{64}$/i;

function isFromCache(res: Response): boolean {
  // The service worker sets this header when it answers from cache because the network failed.
  return res.headers.get('x-kp7-from-cache') === '1' || (typeof navigator !== 'undefined' && navigator.onLine === false);
}

export function shouldTryPlain(mode: 'plain' | 'encrypted' | null, hostname?: string): boolean {
  if (mode === 'encrypted') return false;
  const host = hostname ?? (typeof location !== 'undefined' ? location.hostname : '');
  return !host.endsWith('.github.io');
}

async function fetchJson<T>(
  path: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; data: T; fromCache: boolean } | { ok: false; status: number }> {
  const res = await fetchImpl(`${DATA_BASE}${path}?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) return { ok: false, status: res.status };
  const type = res.headers.get('content-type') ?? '';
  if (!type.includes('json')) return { ok: false, status: 415 };
  return { ok: true, data: (await res.json()) as T, fromCache: isFromCache(res) };
}

export function parseHmac(value: unknown): string | null {
  const hmac = typeof value === 'string' ? value.trim() : '';
  return HMAC_RE.test(hmac) ? hmac.toLowerCase() : null;
}

export async function fetchHmac(
  fetchImpl: typeof fetch = fetch,
): Promise<{ hmac: string; fromCache: boolean } | null> {
  try {
    const res = await fetchImpl(`${DATA_BASE}content.hmac?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const hmac = parseHmac(await res.text());
    return hmac === null ? null : { hmac, fromCache: isFromCache(res) };
  } catch {
    return null;
  }
}

/**
 * The cheap check between full refreshes: the published hash when it is not the one shown, else null.
 * Offline, missing and malformed answers are null too; the full refresh is what reports those.
 */
export async function newerHash(shown: string, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  const h = await fetchHmac(fetchImpl);
  return h && !h.fromCache && h.hmac !== shown ? h.hmac : null;
}

export interface FetchStrategyState {
  mode: 'plain' | 'encrypted' | null;
  hasPayload: boolean;
  lastHmac: string | null;
}

export type FetchStrategyResult =
  | { kind: 'plain'; data: DashboardPayload; fromCache: boolean }
  | { kind: 'unchanged'; hmac: string; fromCache: boolean }
  | { kind: 'encrypted'; data: EncryptedEnvelope; fromCache: boolean; hmac: string | null }
  | { kind: 'disconnected' };

export async function fetchDashboardResource(
  state: FetchStrategyState,
  opts: { hostname?: string; fetchImpl?: typeof fetch } = {},
): Promise<FetchStrategyResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;

  // 1) Local / private hosting: plaintext payload (skip on GitHub Pages and once encrypted mode is known).
  if (shouldTryPlain(state.mode, opts.hostname)) {
    const plain = await fetchJson<DashboardPayload>('dashboard.json', fetchImpl);
    if (plain.ok) {
      return { kind: 'plain', data: plain.data, fromCache: plain.fromCache };
    }
  }

  // 2) Encrypted payload already open (only those have a lastHmac): check tiny 64 B content.hmac before re-downloading dashboard.enc.json.
  if (state.hasPayload && state.lastHmac !== null) {
    const h = await fetchHmac(fetchImpl);
    if (h?.hmac === state.lastHmac) {
      return { kind: 'unchanged', hmac: h.hmac, fromCache: h.fromCache };
    }
  }

  // 3) Public static hosting: encrypted payload.
  const enc = await fetchJson<EncryptedEnvelope>('dashboard.enc.json', fetchImpl);
  if (!enc.ok) {
    return { kind: 'disconnected' };
  }
  return {
    kind: 'encrypted',
    data: enc.data,
    fromCache: enc.fromCache,
    // Null on envelopes published before contentHmac existed: the next refresh then downloads in full.
    hmac: parseHmac(enc.data.contentHmac),
  };
}
