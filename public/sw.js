/* Command Center service worker.
 * - App page: answered from the saved copy at once, then refreshed in the background, so a new
 *   deploy shows on the next open (the page offers a reload sooner, see src/app/data/appUpdate.ts).
 *   The app's Reload buttons, and a browser reload where the browser marks one, wait up to eight
 *   seconds for that refresh first.
 * - Hashed /assets and icons: cache-first.
 * - Data (data/*.json): network-first, fall back to the last cached copy when offline.
 *   The cached data file is the *encrypted* envelope on public hosting.
 * - GitHub API and cross-origin requests: never cached.
 * Recovering from a bad deploy: docs/architecture.md, "App shell cache".
 */
const SHELL = 'kp7-shell-v3';
const DATA = 'kp7-data-v2'; // Holds the saved data across worker versions. Never rename with SHELL.
const HOME = new URL('./', self.location.href).href;
const INDEX = `${HOME}index.html`;
const STATIC = ['manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png'].map((p) => HOME + p);
// Local preview and dev servers answer instantly and rebuild often: never show them a saved page first.
const LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(self.location.hostname);
const UPDATE_TIMEOUT_MS = 60_000;
const RELOAD_WAIT_MS = 8_000;
const RECHECK_MS = 60_000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((c) => c.addAll(STATIC))
      .then(() => updateShell('reload'))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k === 'kp7-shell-v2').map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function networkFirst(request, cacheName, cacheKey) {
  const cache = await caches.open(cacheName).catch(() => null);
  if (!cache) return fetch(request);
  try {
    const res = await fetch(request);
    // A full disk must not turn a good answer into an old one.
    if (res.ok) await cache.put(cacheKey, res.clone()).catch(() => undefined);
    return res;
  } catch (err) {
    const hit = await cache.match(cacheKey);
    if (!hit) throw err;
    // Mark cache fallbacks so the app can honestly say "Offline — showing cached data".
    const headers = new Headers(hit.headers);
    headers.set('x-kp7-from-cache', '1');
    return new Response(await hit.blob(), { status: hit.status, statusText: hit.statusText, headers });
  }
}

const isHtml = (res) => (res.headers.get('content-type') ?? '').includes('text/html');
const assetUrls = (html) => [...html.matchAll(/(?:src|href)="\.\/(assets\/[^"]+)"/g)].map((m) => HOME + m[1]);
const savedPage = async () => (await caches.open(SHELL)).match(INDEX);

// File names are content hashes, so any good copy is the right one; only a bad one is worth re-asking for.
async function saveAsset(cache, url, signal) {
  if (await cache.match(url)) return;
  for (const mode of ['default', 'reload']) {
    const res = await fetch(url, { cache: mode, signal });
    if (res.ok && !isHtml(res)) return cache.put(url, res);
  }
  throw new Error(`Missing asset ${url}`);
}

/** Save the current page, but only after everything it loads is saved: a saved page can always start. */
async function updateShell(cacheMode) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), UPDATE_TIMEOUT_MS);
  try {
    // Never from the HTTP cache alone: it may hold a page whose assets are already gone.
    const res = await fetch(HOME, { cache: cacheMode, signal: abort.signal });
    const html = await res.clone().text();
    const assets = assetUrls(html);
    if (!res.ok || res.redirected || !isHtml(res) || !assets.some((url) => url.endsWith('.js'))) throw new Error('Not the app page');
    const cache = await caches.open(SHELL);
    await Promise.all(assets.map((url) => saveAsset(cache, url, abort.signal)));
    const before = await (await cache.match(INDEX))?.text();
    if (before === html) return;
    await cache.put(INDEX, res);
    // Keep the previous build too: another tab may still be running it.
    const keep = new Set([...assets, ...assetUrls(before ?? '')]);
    const old = (await cache.keys()).filter((r) => r.url.startsWith(`${HOME}assets/`) && !keep.has(r.url));
    await Promise.all(old.map((r) => cache.delete(r))).catch(() => undefined);
  } finally {
    clearTimeout(timer);
  }
}

let updating = null;
let updatedAt = 0;
/** One update at a time, shared by every tab. Never rejects: the saved page stays as it was. */
function refreshShell() {
  updating ??= updateShell('no-cache')
    .then(() => (updatedAt = Date.now()))
    .catch(() => undefined)
    .finally(() => (updating = null));
  return updating;
}

// Chrome marks a reload by asking for the page past the HTTP cache. Safari does not (seen on iOS 27.3),
// so the app's own buttons ask for the update by message before they reload.
const isReload = (request) => ['no-cache', 'reload', 'no-store'].includes(request.cache);

// Only the requesting document has already waited. A tab can close before it
// reloads, so expire the entry even if no replacement navigation ever arrives.
const waitedClients = new Set();

async function openApp(request, replacesClientId) {
  const waited = waitedClients.delete(replacesClientId);
  // Pressing Reload means "get me the new one": give the update time to finish (the old page stays on screen).
  if (isReload(request) && !waited) await Promise.race([refreshShell(), new Promise((done) => setTimeout(done, RELOAD_WAIT_MS))]);
  const saved = LOCAL ? undefined : await savedPage().catch(() => undefined);
  if (saved) return saved;
  try {
    return await fetch(request);
  } catch (err) {
    const fallback = await savedPage();
    if (!fallback) throw err;
    return fallback;
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.includes('/data/')) {
    // Ignore cache-busting query when storing so offline lookups still match.
    const key = new Request(url.origin + url.pathname);
    event.respondWith(networkFirst(req, DATA, key));
    return;
  }
  if (req.mode === 'navigate') {
    const page = url.origin + url.pathname;
    if (page !== HOME && page !== INDEX) {
      event.respondWith(fetch(req).catch(async (err) => (await savedPage()) ?? Promise.reject(err)));
      return;
    }
    event.respondWith(openApp(req, event.replacesClientId));
    event.waitUntil(refreshShell());
    return;
  }
  if (url.pathname.includes('/assets/') || url.pathname.includes('/icons/')) {
    event.respondWith(
      caches.match(req).catch(() => undefined).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              event.waitUntil(
                caches
                  .open(SHELL)
                  .then((c) => c.put(req, copy))
                  .catch(() => undefined),
              );
            }
            return res;
          }),
      ),
    );
  }
});

// A page asks which build is saved now, to tell the user when it is running an older one.
self.addEventListener('message', (event) => {
  if (event.data === 'kp7-update') {
    const id = event.source?.id;
    if (id) {
      waitedClients.add(id);
      setTimeout(() => waitedClients.delete(id), RELOAD_WAIT_MS + 2000);
    }
    event.waitUntil(refreshShell().then(() => event.ports[0]?.postMessage('done')));
    return;
  }
  if (event.data !== 'kp7-shell?') return;
  event.waitUntil(
    (async () => {
      if (updating || Date.now() - updatedAt > RECHECK_MS) await refreshShell();
      const saved = await savedPage();
      if (saved) event.source?.postMessage({ type: 'kp7-shell', assets: assetUrls(await saved.text()) });
    })().catch(() => undefined),
  );
});
