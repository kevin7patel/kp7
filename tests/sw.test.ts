/** The real public/sw.js against an in-memory Cache Storage and server. A saved page outlives a deploy, so a slip here is a blank app. */
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isOutdated } from '../src/app/data/appUpdate';

const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const HOME = 'https://demo.github.io/kp7/';
const page = (n: number) => `<script type="module" crossorigin src="./assets/app-${n}.js"></script><link rel="stylesheet" href="./assets/app-${n}.css">`;
const urlOf = (r: RequestInfo | URL) => (r instanceof Request ? r.url : String(r));

class FakeCache {
  map = new Map<string, Response>();
  full = false;
  private fetchIt: (url: string) => Promise<Response>;
  constructor(fetchIt: (url: string) => Promise<Response>) {
    this.fetchIt = fetchIt;
  }
  match = async (r: RequestInfo) => this.map.get(urlOf(r))?.clone();
  put = async (r: RequestInfo, res: Response) => {
    const body = await res.blob();
    if (this.full) throw new DOMException('full', 'QuotaExceededError');
    this.map.set(urlOf(r), new Response(body, res));
  };
  addAll = async (urls: string[]) => void (await Promise.all(urls.map(async (u) => this.put(u, await this.fetchIt(u)))));
  keys = async () => [...this.map.keys()].map((u) => new Request(u));
  delete = async (r: RequestInfo) => this.map.delete(urlOf(r));
}

let stores: Map<string, FakeCache>;
let server: Record<string, string>;
let online: boolean;
let calls: { url: string; cache?: string }[];

/** Publish build n; the assets of earlier builds disappear from the server, as on GitHub Pages. */
const deploy = (n: number) =>
  (server = { [HOME]: page(n), [`${HOME}assets/app-${n}.js`]: `js${n}`, [`${HOME}assets/app-${n}.css`]: `css${n}`, [`${HOME}manifest.webmanifest`]: '{}', [`${HOME}icons/icon.svg`]: 'i', [`${HOME}icons/icon-192.png`]: 'i' });

const fakeFetch = async (r: { url: string } | string, init?: RequestInit) => {
  const url = (typeof r === 'string' ? r : r.url).split('?')[0]!;
  calls.push({ url, cache: init?.cache });
  if (!online) throw new TypeError('offline');
  const body = server[url];
  const type = url === HOME || body === undefined ? 'text/html' : 'text/plain';
  return new Response(body ?? '404', { status: body === undefined ? 404 : 200, headers: { 'content-type': type } });
};

const cache = (name: string) => {
  if (!stores.has(name)) stores.set(name, new FakeCache(fakeFetch));
  return stores.get(name)!;
};

function worker(origin = HOME) {
  const on: Record<string, (e: unknown) => void> = {};
  const caches = {
    open: async (n: string) => cache(n),
    keys: async () => [...stores.keys()],
    delete: async (n: string) => stores.delete(n),
    match: async (r: RequestInfo) => {
      for (const c of stores.values()) if (await c.match(r)) return c.match(r);
      return undefined;
    },
  };
  const location = new URL('sw.js', origin);
  const self = { location, addEventListener: (t: string, f: (e: unknown) => void) => (on[t] = f), skipWaiting: async () => undefined, clients: { claim: async () => undefined } };
  runInNewContext(source, { self, caches, fetch: fakeFetch, URL, Request, Response, Headers, AbortController, setTimeout, clearTimeout, Date: { now: () => Date.now() } });
  return async (type: string, extra: object = {}) => {
    const waits: Promise<unknown>[] = [];
    let answer: Promise<Response> | undefined;
    on[type]!({ ...extra, waitUntil: (p: Promise<unknown>) => waits.push(p), respondWith: (p: Promise<Response>) => (answer = p) });
    const res = await answer;
    await Promise.all(waits);
    return res;
  };
}
type Worker = ReturnType<typeof worker>;
const visit = async (sw: Worker, over: object = {}) => (await sw('fetch', { request: { method: 'GET', mode: 'navigate', cache: 'default', url: HOME, ...over } }))!.text();
const report = (sw: Worker, what: 'started' | 'crashed', n: number) => sw('message', { data: { type: `kp7-${what}`, script: `${HOME}assets/app-${n}.js` } });
const shell = () => [...cache('kp7-shell-v3').map.keys()].filter((u) => !/icons|manifest/.test(u)).map((u) => u.slice(HOME.length)).sort();

beforeEach(() => {
  stores = new Map();
  online = true;
  calls = [];
  deploy(1);
});

describe('service worker app shell', () => {
  it('opens the saved page and shows a new deploy on the next visit', async () => {
    const sw = worker();
    await sw('install');
    deploy(2);
    expect(await visit(sw)).toBe(page(1));
    expect(await visit(sw)).toBe(page(2));
  });

  it('gets the new deploy with a single reload, and the saved page when that fails', async () => {
    const sw = worker();
    await sw('install');
    deploy(2);
    expect(await visit(sw, { cache: 'no-cache' })).toBe(page(2));
    online = false;
    expect(await visit(sw, { cache: 'no-cache' })).toBe(page(2));
  });

  it('updates before a page reloads itself, since Safari does not mark that visit as a reload', async () => {
    const sw = worker();
    await sw('install');
    deploy(2);
    const sent: string[] = [];
    await sw('message', { data: 'kp7-update', ports: [{ postMessage: (m: string) => sent.push(m) }] });
    expect(sent).toEqual(['done']);
    expect(await visit(sw)).toBe(page(2));
    deploy(3);
    online = false; // still answers, so the page is not left waiting
    await sw('message', { data: 'kp7-update', ports: [{ postMessage: (m: string) => sent.push(m) }] });
    expect(sent).toHaveLength(2);
  });

  it('never saves a page whose files are missing, or a page that is not the app', async () => {
    const sw = worker();
    await sw('install');
    deploy(2);
    delete server[`${HOME}assets/app-2.css`];
    await visit(sw);
    expect(await visit(sw)).toBe(page(1));
    server[HOME] = '<h1>Sign in to the Wi-Fi</h1>';
    await visit(sw);
    expect(await visit(sw)).toBe(page(1));
    await expect(worker()('install')).rejects.toThrow('Not the app page');
  });

  it('keeps the previous build for open tabs and purges older ones', async () => {
    const sw = worker();
    await sw('install');
    deploy(2);
    await visit(sw);
    await visit(sw); // unchanged page: must not forget which build came before
    expect(shell()).toEqual(['assets/app-1.css', 'assets/app-1.js', 'assets/app-2.css', 'assets/app-2.js', 'index.html', 'last-good.html']);
    await report(sw, 'started', 2);
    deploy(3);
    await visit(sw);
    expect(shell()).toEqual(['assets/app-2.css', 'assets/app-2.js', 'assets/app-3.css', 'assets/app-3.js', 'index.html', 'last-good.html']);
  });

  it('upgrades from the v2 worker: asks past the HTTP cache and carries the saved data over', async () => {
    await cache('kp7-shell-v2').put(`${HOME}index.html`, new Response(page(0)));
    await cache('kp7-data-v2').put(`${HOME}data/dashboard.enc.json`, new Response('saved'));
    cache('other-app');
    const sw = worker();
    await sw('install');
    await sw('activate');
    expect(calls.find((c) => c.url === HOME)?.cache).toBe('reload');
    expect([...stores.keys()].sort()).toEqual(['kp7-data-v2', 'kp7-shell-v3', 'other-app']);
    online = false;
    expect(await visit(sw)).toBe(page(1));
    const data = await sw('fetch', { request: { method: 'GET', mode: 'cors', url: `${HOME}data/dashboard.enc.json?t=1` } });
    expect([data!.headers.get('x-kp7-from-cache'), await data!.text()]).toEqual(['1', 'saved']);
  });

  it('keeps the saved page and answers with fresh data when storage is full', async () => {
    const sw = worker();
    await sw('install');
    cache('kp7-shell-v3').full = cache('kp7-data-v2').full = true;
    deploy(2);
    server[`${HOME}data/dashboard.enc.json`] = 'fresh';
    await visit(sw);
    expect(await visit(sw)).toBe(page(1));
    const data = await sw('fetch', { request: { method: 'GET', mode: 'cors', url: `${HOME}data/dashboard.enc.json?t=1` } });
    expect(await data!.text()).toBe('fresh');
  });

  it('stays network-first on localhost, where builds change under the page', async () => {
    const local = 'http://localhost:4173/';
    const at = (n: number) => (server = Object.fromEntries(Object.entries(deploy(n)).map(([k, v]) => [k.replace(HOME, local), v])));
    at(1);
    const sw = worker(local);
    await cache('kp7-shell-v3').put(`${local}index.html`, new Response(page(1)));
    at(2);
    expect(await visit(sw, { url: local })).toBe(page(2));
  });

  it('tells a page which build is saved, so only an older page offers a reload', async () => {
    const sw = worker();
    await sw('install');
    deploy(2);
    const sent: { assets: string[] }[] = [];
    await sw('message', { data: 'kp7-shell?', source: { postMessage: (m: { assets: string[] }) => sent.push(m) } });
    expect(isOutdated([`${HOME}assets/app-1.js`, `${HOME}assets/app-1.css`], sent[0]!.assets)).toBe(true);
    expect(isOutdated([`${HOME}assets/app-2.js`, `${HOME}assets/app-2.css`], sent[0]!.assets)).toBe(false);
    expect(isOutdated([], sent[0]!.assets)).toBe(false); // dev server: no built assets
  });
});

it('keeps explicit reloads independent across tabs', async () => {
  const sw = worker();
  await sw('install');
  await sw('message', { source: { id: 'A' }, data: 'kp7-update', ports: [{ postMessage: () => undefined }] });
  // A closes without reloading. Tab B asks for a newer deployment.
  deploy(2);
  const res = await sw('fetch', { replacesClientId: 'B', request: { method: 'GET', mode: 'navigate', cache: 'no-cache', url: HOME } });
  expect(await res!.text()).toBe(page(2));
});

describe('a saved build that crashes at startup', () => {
  /** Build 1 works, build 2 is saved and opened. */
  const opened2 = async () => {
    const sw = worker();
    await sw('install');
    await report(sw, 'started', 1);
    deploy(2);
    await visit(sw);
    expect(await visit(sw)).toBe(page(2));
    return sw;
  };
  afterEach(() => vi.useRealTimers());

  it('opens the last good build next, also offline and in a restarted worker, and offers no reload into the crash', async () => {
    const sw = await opened2();
    await report(sw, 'crashed', 2);
    expect(await visit(sw)).toBe(page(1));
    online = false;
    const restarted = worker();
    expect(await visit(restarted)).toBe(page(1));
    const sent: { assets: string[] }[] = [];
    await restarted('message', { data: 'kp7-shell?', source: { postMessage: (m: { assets: string[] }) => sent.push(m) } });
    expect(isOutdated([`${HOME}assets/app-1.js`], sent[0]!.assets)).toBe(false);
  });

  it('picks up the fixed build, and skips a second crashing one without losing the good one', async () => {
    const sw = await opened2();
    await report(sw, 'crashed', 2);
    deploy(3);
    await visit(sw);
    expect(await visit(sw)).toBe(page(3));
    await report(sw, 'crashed', 3);
    expect(await visit(sw)).toBe(page(1));
    deploy(4);
    expect(await visit(sw, { cache: 'no-cache' })).toBe(page(4));
  });

  it('never goes back without a crash report, however often a build is closed early', async () => {
    const sw = await opened2();
    for (let i = 0; i < 5; i++) expect(await visit(sw)).toBe(page(2));
    await report(sw, 'crashed', 1); // an old tab
    await report(sw, 'crashed', 9); // a build that is no longer saved
    expect(await visit(sw)).toBe(page(2));
    await report(sw, 'started', 1); // an old tab is no proof for build 2
    await report(sw, 'crashed', 2);
    expect(await visit(sw)).toBe(page(1));
  });

  it('keeps a build that has worked, even when it crashes later', async () => {
    const sw = await opened2();
    await report(sw, 'started', 2);
    await report(sw, 'crashed', 2);
    expect(await visit(sw)).toBe(page(2));
  });

  it('returns to the newest build when the old one crashes too, or after a day', async () => {
    const sw = await opened2();
    await report(sw, 'crashed', 2);
    await report(sw, 'crashed', 1);
    expect(await visit(sw)).toBe(page(2));
    await report(sw, 'crashed', 2);
    expect(await visit(sw)).toBe(page(1));
    vi.useFakeTimers({ now: Date.now() + 25 * 3600_000, toFake: ['Date'] });
    expect(await visit(sw)).toBe(page(2));
  });

  it('asks the network when no good build is saved or its files are gone, and falls back to the newest offline', async () => {
    const sw = worker();
    await sw('install');
    await report(sw, 'crashed', 1);
    deploy(2);
    expect(await visit(sw)).toBe(page(2));
    await report(sw, 'started', 2);
    deploy(3);
    await visit(sw);
    await report(sw, 'crashed', 3);
    cache('kp7-shell-v3').map.delete(`${HOME}assets/app-2.js`);
    deploy(4);
    delete server[`${HOME}assets/app-4.js`]; // not saved, but the network page is still the best answer
    expect(await visit(sw)).toBe(page(4));
    online = false;
    expect(await visit(sw)).toBe(page(3));
  });
});
