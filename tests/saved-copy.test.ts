/// <reference types="vite/client" />
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DashboardPayload, EncryptedEnvelope } from '../src/shared/types';

// A minimal hook host: the real useDashboard runs unmodified, effects are triggered by hand.
const host = vi.hoisted(() => ({ slots: [] as unknown[], i: 0 }));
vi.mock('react', () => ({
  useState: (init: unknown) => {
    const n = host.i++;
    if (!(n in host.slots)) host.slots[n] = typeof init === 'function' ? (init as () => unknown)() : init;
    const set = (v: unknown) => {
      host.slots[n] = typeof v === 'function' ? (v as (s: unknown) => unknown)(host.slots[n]) : v;
    };
    return [host.slots[n], set];
  },
  useRef: (init: unknown) => {
    const n = host.i++;
    return (host.slots[n] ??= { current: init });
  },
  useCallback: (fn: unknown) => fn,
  useEffect: () => undefined,
}));

import { demoPayload } from '../src/metrics/demo';
import { encryptJson, generateKey } from '../src/shared/crypto';
import { createLoadOrder, DATA_CACHE } from '../src/app/data/savedCopy';
import { syncView, useDashboard } from '../src/app/data/useDashboard';

const HASH = { A: 'a'.repeat(64), B: 'b'.repeat(64), C: 'c'.repeat(64) };
const KEY = generateKey();
const now = new Date();
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600_000).toISOString();
const base = demoPayload(now, 'America/Chicago');
/** Invented payloads told apart by timezone. */
const payload = (tag: string, hours = 1): DashboardPayload => ({ ...base, timezone: tag, source: { ...base.source, kind: 'notion-api', capturedAt: hoursAgo(hours) } });
const seal = async (tag: string, hash: string | null, key = KEY, hours = 1): Promise<EncryptedEnvelope> => {
  const { contentHmac: _omit, ...env } = await encryptJson(payload(tag, hours), key, hoursAgo(hours));
  return hash ? { ...env, contentHmac: hash } : env;
};

type Reply = (r: Response | Error) => void;
let waiting: { url: string; reply: Reply }[];
let cached: EncryptedEnvelope | string | null;
let puts: { url: string; body: string }[];
let local: Map<string, string>;

const ok = (body: unknown, headers: Record<string, string> = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { headers: { 'content-type': 'application/json', ...headers } });
const FROM_CACHE = { 'x-kp7-from-cache': '1' };
const dropped = () => new TypeError('Failed to fetch');

const render = () => {
  host.i = 0;
  // eslint-disable-next-line react-hooks/rules-of-hooks -- the mocked hooks above are plain functions
  return useDashboard();
};
const state = () => render().state;
const shown = () => state().payload?.timezone ?? null;
const view = () => syncView(state(), now);
const until = (check: () => unknown) => vi.waitFor(() => expect(check()).toBeTruthy(), { interval: 1 });
/** Lets everything that can still happen without the network happen. */
const settle = () => new Promise((r) => setTimeout(r, 25));
/** Answers the oldest pending request for a data file. */
async function answer(file: string, r: Response | Error) {
  await until(() => waiting.some((w) => w.url.includes(file)));
  waiting.splice(waiting.findIndex((w) => w.url.includes(file)), 1)[0]!.reply(r);
}
const ENC = 'dashboard.enc.json';
const HMAC = 'content.hmac';

function setup(opts: { controlled?: boolean; key?: string | null } = {}) {
  host.slots = [];
  waiting = [];
  puts = [];
  local = new Map(opts.key === null ? [] : [['kp7.dataKey', opts.key ?? KEY]]);
  vi.stubGlobal('localStorage', { getItem: (k: string) => local.get(k) ?? null, setItem: (k: string, v: string) => local.set(k, v), removeItem: (k: string) => local.delete(k) });
  vi.stubGlobal('location', { href: 'https://x.github.io/kp7/#/today', hostname: 'x.github.io', search: '' });
  vi.stubGlobal('navigator', { serviceWorker: { controller: opts.controlled === false ? null : {}, ready: Promise.resolve() } });
  const match = async () => (cached === null ? undefined : ok(cached));
  vi.stubGlobal('caches', { match, open: async () => ({ match, put: async (url: string, r: Response) => puts.push({ url, body: await r.text() }) }) });
  vi.stubGlobal('fetch', (url: string) =>
    url.startsWith('https://api.github.com') ? Promise.resolve(ok({ workflow_runs: [] })) : new Promise((res, rej) => waiting.push({ url, reply: (r) => (r instanceof Error ? rej(r) : res(r)) })),
  );
}

beforeEach(() => {
  cached = null;
  setup();
});

describe('saved copy on the first load', () => {
  it('shows the saved copy as Checking while the network is pending, then the network result as Synced', async () => {
    cached = await seal('saved', HASH.A);
    void render().load();
    await until(() => shown() === 'saved');
    expect(view()).toMatchObject({ kind: 'checking', checking: true, lastSynced: state().payload!.source.capturedAt });
    expect(state().fetchedAt).toBeNull();

    await answer(HMAC, ok(HASH.B));
    await answer(ENC, ok(await seal('network', HASH.B)));
    await until(() => shown() === 'network');
    expect(view()).toMatchObject({ kind: 'live', label: 'Synced' });
  });

  it('ends Synced without a download when the hash is unchanged', async () => {
    cached = await seal('saved', HASH.A);
    void render().load();
    await answer(HMAC, ok(HASH.A));
    await until(() => state().fetchedAt !== null);
    expect(shown()).toBe('saved');
    expect(view().kind).toBe('live');
    expect(waiting).toEqual([]);
  });

  it('works without contentHmac and does not decrypt the same ciphertext twice', async () => {
    const env = await seal('saved', null);
    cached = env;
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
    void render().load();
    await until(() => shown() === 'saved');
    await answer(ENC, ok(env));
    await until(() => state().fetchedAt !== null);
    expect(view().kind).toBe('live');
    expect(decrypt).toHaveBeenCalledTimes(1);
    decrypt.mockRestore();
  });

  it('never lets a slow cached decrypt overwrite the network result', async () => {
    cached = await seal('saved', null);
    const real = crypto.subtle.decrypt.bind(crypto.subtle);
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const slow = vi.spyOn(crypto.subtle, 'decrypt').mockImplementationOnce(async (...a) => {
      await gate;
      return real(...a);
    });
    void render().load();
    await answer(ENC, ok(await seal('network', null)));
    await until(() => shown() === 'network');
    release();
    await settle();
    expect(shown()).toBe('network');
    slow.mockRestore();
  });

  it('keeps the saved copy and says Offline when the request fails', async () => {
    cached = await seal('saved', null);
    void render().load();
    await until(() => shown() === 'saved');
    await answer(ENC, dropped());
    await until(() => state().offline);
    expect(shown()).toBe('saved');
    expect(view()).toMatchObject({ kind: 'offline' });
  });

  it('does not treat the service worker offline fallback as a confirmation', async () => {
    const env = await seal('saved', HASH.A);
    cached = env;
    void render().load();
    await answer(HMAC, ok(HASH.A, FROM_CACHE));
    await until(() => state().offline);
    expect(state().fetchedAt).toBeNull();
    expect(view().kind).toBe('offline');
  });

  it.each([
    ['corrupt', async () => 'not json'],
    ['wrong key', async () => seal('foreign', HASH.A, generateKey())],
    ['another schema', async () => encryptJson({ ...payload('future'), schemaVersion: 2 }, KEY, now.toISOString())],
  ])('ignores a %s saved copy and waits for the network', async (_name, make) => {
    cached = await make();
    void render().load();
    await settle();
    expect(state()).toMatchObject({ status: 'loading', payload: null });
    if (waiting[0]!.url.includes(HMAC)) await answer(HMAC, ok(HASH.A)); // "unchanged" must not count: nothing opened
    await answer(ENC, ok(await seal('network', HASH.A)));
    await until(() => shown() === 'network');
    expect(view().kind).toBe('live');
  });

  it('drops the saved copy when the network answer needs another key or is gone', async () => {
    cached = await seal('saved', null);
    void render().load();
    await until(() => shown() === 'saved');
    await answer(ENC, ok(await seal('rekeyed', null, generateKey())));
    await until(() => state().status === 'badkey');
    expect(shown()).toBeNull();

    setup();
    void render().load();
    await until(() => shown() === 'saved');
    await answer(ENC, new Response('', { status: 404 }));
    await until(() => state().status === 'disconnected');
    expect(shown()).toBeNull();
  });

  it('keeps the saved copy and asks for a reload when the published format is newer', async () => {
    cached = await seal('saved', null);
    void render().load();
    await answer(ENC, ok({ ...(await seal('network', null)), v: 3 }));
    await until(() => state().needsReload);
    expect(shown()).toBe('saved');
    expect(view()).toMatchObject({ kind: 'error', label: 'Reload needed' });
  });

  it('reads nothing saved without a key, in demo mode or without a controlling service worker', async () => {
    cached = await seal('saved', null);
    for (const opts of [{ key: null }, { controlled: false }]) {
      setup(opts);
      void render().load();
      await settle();
      expect(state()).toMatchObject({ status: 'loading', payload: null });
    }
    setup();
    local.set('kp7.demo', '1');
    await render().load();
    await settle();
    expect(state().mode).toBe('demo');
    expect(waiting).toEqual([]);
  });

  it('saves only the encrypted envelope after a first visit', async () => {
    setup({ controlled: false });
    const env = await seal('network', null);
    void render().load();
    await answer(ENC, ok(env));
    await until(() => puts.length);
    expect(puts).toEqual([{ url: 'https://x.github.io/kp7/data/dashboard.enc.json', body: JSON.stringify(env) }]);
  });

  it('uses the cache name the service worker uses', () => {
    const worker = new Function('self', 'caches', `${readFileSync('public/sw.js', 'utf8')}; return DATA`) as (s: unknown, c: unknown) => string;
    expect(worker({ location: new URL('https://x.github.io/kp7/sw.js'), addEventListener: () => undefined }, {})).toBe(DATA_CACHE);
  });
});

describe('overlapping loads', () => {
  it('ignores an older load that answers after a newer one', async () => {
    void render().load();
    await until(() => waiting.length === 1);
    void render().load({ silent: true });
    await until(() => waiting.length === 2);
    const [older, newer] = waiting;
    newer!.reply(ok(await seal('new', HASH.B)));
    await until(() => shown() === 'new');
    older!.reply(ok(await seal('old', HASH.A)));
    await settle();
    expect(shown()).toBe('new');
  });

  it('ignores an older load that fails after a newer one answered, or while one is pending', async () => {
    cached = await seal('saved', null);
    void render().load();
    await until(() => shown() === 'saved');
    void render().load({ silent: true });
    await until(() => waiting.length === 2);
    await answer(ENC, dropped());
    await settle();
    expect(view().kind).toBe('checking');
    await answer(ENC, ok(await seal('new', null)));
    await until(() => shown() === 'new');
    expect(state().offline).toBe(false);
  });

  it('a hung request does not block later loads', async () => {
    void render().load();
    await until(() => waiting.length === 1);
    void render().load({ silent: true });
    await until(() => waiting.length === 2);
    waiting[1]!.reply(ok(await seal('new', null)));
    await until(() => shown() === 'new');
  });

  it('a key change drops the unconfirmed copy and everything in flight', async () => {
    cached = await seal('saved', null);
    void render().load();
    await until(() => shown() === 'saved');
    render().setKey(null);
    expect(shown()).toBeNull();
    await answer(ENC, ok(await seal('old key', null)));
    await settle();
    expect(shown()).toBeNull();
    await answer(ENC, ok(await seal('old key', null)));
    await until(() => state().status === 'locked');
  });

  it('hides even a confirmed copy immediately when the key is removed offline', async () => {
    void render().load();
    await answer(ENC, ok(await seal('confirmed', HASH.A)));
    await until(() => shown() === 'confirmed');
    render().setKey(null);
    expect(shown()).toBeNull();
    await answer(ENC, dropped());
    await until(() => state().offline);
    expect(shown()).toBeNull();
  });

  it('demo mode is never replaced by a load that started before it', async () => {
    cached = await seal('saved', null);
    void render().load();
    await until(() => shown() === 'saved');
    render().setDemo(true);
    await render().load();
    await answer(ENC, ok(await seal('network', null)));
    await settle();
    expect(state().mode).toBe('demo');
  });

  it('only the newest load may report a failure', () => {
    const order = createLoadOrder();
    const first = order.start();
    const second = order.start();
    expect(order.failureCounts(first)).toBe(false);
    expect(order.failureCounts(second)).toBe(true);
    expect(order.answer(second)).toBe(true);
    expect(order.answer(first)).toBe(false);
  });
});

describe('freshness of a saved copy', () => {
  it('keeps the stale warning visible while checking, without claiming that syncs failed', async () => {
    cached = await seal('saved', null, KEY, 20);
    void render().load();
    await until(() => shown() === 'saved');
    expect(view()).toMatchObject({ kind: 'stale', checking: true, detail: 'This saved copy is 20h old. Checking for newer data.' });
  });

  it('keeps the sync-failing warning visible while checking', async () => {
    cached = await seal('saved', null);
    void render().load();
    await until(() => shown() === 'saved');
    const failing = { ...state(), lastRun: { status: 'completed', conclusion: 'failure', updatedAt: now.toISOString() } as never };
    expect(syncView(failing, now)).toMatchObject({ kind: 'error', label: 'Sync failing', checking: true });
  });
});
