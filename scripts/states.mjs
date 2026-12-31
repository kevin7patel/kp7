// Behavioural checks for every connection/freshness state against the production build.
// Network is intercepted, so no real data or GitHub access is needed.
//   npx tsx scripts/make-fixtures.ts && node scripts/states.mjs [baseUrl] [--jobs=12]
// Every scenario has its own browser context and mostly waits, so they run in parallel; results print in file order.
import { readFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { availableParallelism } from 'node:os';
import { chromium } from 'playwright-core';
import { findChromium } from './find-chromium.mjs';

const args = process.argv.slice(2);
const base = args.find((a) => !a.startsWith('--')) ?? 'http://localhost:4173/';
const jobs = Math.max(1, Number(args.find((a) => a.startsWith('--jobs='))?.split('=')[1]) || Math.min(12, 2 * availableParallelism()));
const live = JSON.parse(readFileSync('.data/fixtures/live.json', 'utf8'));
const enc = readFileSync('.data/fixtures/live.enc.json', 'utf8');
const key = readFileSync('.data/fixtures/key.txt', 'utf8').trim();
const out = '.artifacts/screenshots/states';
mkdirSync(out, { recursive: true });

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: typeof body === 'string' ? body : JSON.stringify(body) });
const notFound = { status: 404, contentType: 'text/html', body: '<h1>404</h1>' };
const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString();
const withCaptured = (iso) => ({ ...live, source: { ...live.source, capturedAt: iso } });
const runs = (conclusion, updated) => ({ workflow_runs: [{ id: 1, status: 'completed', conclusion, updated_at: updated, created_at: updated, html_url: 'https://github.com/kevin7patel/kp7/actions/runs/1', event: 'schedule' }] });

const browser = await chromium.launch({ executablePath: findChromium() });
const queue = [];
const scenario = (name, spec) => queue.push(() => runScenario(name, spec));

async function runScenario(name, { plain, encrypted, gh, init, storage = {}, hash = '#/today', viewport = { width: 1280, height: 860 }, act, expect: checks }) {
  // Service workers are blocked here so network mocks apply; the real SW is tested separately below.
  const ctx = await browser.newContext({ viewport, timezoneId: 'America/Chicago', serviceWorkers: 'block' });
  await ctx.addInitScript((s) => {
    for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v);
  }, storage);
  if (init) await ctx.addInitScript(init);
  await ctx.route('**/data/dashboard.json*', (r) => r.fulfill(plain ? json(plain) : notFound));
  await ctx.route('**/data/dashboard.enc.json*', (r) => r.fulfill(encrypted ? json(encrypted) : notFound));
  await ctx.route('https://api.github.com/**', (r) => r.fulfill(gh ? json(gh) : json({ workflow_runs: [] })));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(base + hash, { waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  if (act) await act(page, ctx);
  const failures = [];
  for (const [label, fn] of Object.entries(checks)) {
    try {
      if (!(await fn(page))) failures.push(label);
    } catch (e) {
      failures.push(`${label} (${e.message.split('\n')[0]})`);
    }
  }
  if (errors.length) failures.push(`page errors: ${errors.join(' | ')}`);
  await page.screenshot({ path: `${out}/${name}.png` });
  await ctx.close();
  return { name, ok: failures.length === 0, failures };
}

const text = (page, t) => page.getByText(t, { exact: false }).first().isVisible();
const pill = (page) => page.locator('.sync').first().innerText();

scenario('live-fresh', {
  plain: withCaptured(hoursAgo(0.1)),
  expect: {
    'pill says Synced': async (p) => /Synced/.test(await pill(p)),
    'no freshness banner': async (p) => (await p.locator('.banner').count()) === 0,
    'overdue count rendered': async (p) => (await p.locator('section[aria-label="Overdue"] .value').innerText()).trim() === '1',
    // No explicit needs-Kevin signal in the schema → honest "Waiting" (on anyone), not "Waiting on you".
    'waiting rendered honestly': async (p) => (await p.locator('section[aria-label="Waiting"] .value').innerText()).trim() === '1',
    'no "Waiting on you" claim': async (p) => (await p.locator('section[aria-label="Waiting on you"]').count()) === 0,
    'day plan has afternoon task': (p) => text(p, 'Afternoon call'),
    'focus ranks Top 3 first': async (p) => /Approve quote/.test(await p.locator('.rank').first().locator('xpath=..').innerText()),
    'projects card lists a project': (p) => text(p, 'Lobby refresh'),
  },
});

scenario('stale', {
  plain: withCaptured(hoursAgo(5)),
  expect: {
    'pill says Stale': async (p) => /Stale/.test(await pill(p)),
    'stale banner explains': (p) => text(p, 'No successful sync in 5h'),
    'data still shown': async (p) => (await p.locator('section[aria-label="Overdue"] .value').innerText()).trim() === '1',
  },
});

scenario('sync-error', {
  encrypted: enc,
  storage: { 'kp7.dataKey': key },
  gh: runs('failure', new Date(Date.now() + 60_000).toISOString()),
  expect: {
    'pill says Sync failing': async (p) => /Sync failing/.test(await pill(p)),
    'error banner with run link': (p) => p.getByRole('link', { name: 'View run' }).isVisible(),
    'last good data still shown': async (p) => (await p.locator('section[aria-label="Overdue"] .value').innerText()).trim() === '1',
  },
});

scenario('locked', {
  encrypted: enc,
  expect: {
    'lock screen shown': (p) => text(p, 'Unlock your dashboard'),
    'no data rendered': async (p) => (await p.locator('section[aria-label="Overdue"]').count()) === 0,
  },
});

scenario('wrong-key', {
  encrypted: enc,
  storage: { 'kp7.dataKey': 'A'.repeat(43) },
  expect: { 'bad key message': (p) => text(p, 'can’t unlock this data') },
});

// A good key that cannot open the payload for another reason is never called wrong, and is kept.
const keyKept = {
  'no wrong-key message': async (p) => (await p.getByText('can’t unlock this data').count()) === 0 && (await p.getByLabel('Dashboard key').count()) === 0,
  'saved key kept': async (p) => (await p.evaluate(() => localStorage.getItem('kp7.dataKey'))) === key,
};

scenario('old-browser', {
  encrypted: enc,
  storage: { 'kp7.dataKey': key },
  init: () => delete window.DecompressionStream,
  expect: { 'old browser message': (p) => text(p, 'This browser is too old to open the dashboard'), 'pill agrees': async (p) => /Browser too old/.test(await pill(p)), ...keyKept },
});

scenario('newer-format', {
  encrypted: { ...JSON.parse(enc), v: 3 },
  storage: { 'kp7.dataKey': key },
  expect: { 'reload message': (p) => text(p, 'Reload to update the dashboard'), 'pill agrees': async (p) => /Update needed/.test(await pill(p)), ...keyKept },
});

scenario('unlock-link', {
  encrypted: enc,
  hash: `#k=${key}`,
  expect: {
    'unlocked and rendered': async (p) => (await p.locator('section[aria-label="Overdue"] .value').innerText()).trim() === '1',
    'key removed from URL': async (p) => !(await p.evaluate(() => location.hash)).includes('k='),
    'key stored on device': async (p) => (await p.evaluate(() => localStorage.getItem('kp7.dataKey'))) !== null,
  },
});

scenario('disconnected', {
  expect: {
    'no-data screen': (p) => text(p, 'No data published yet'),
    'demo escape hatch': (p) => p.getByRole('button', { name: 'Preview with demo data' }).isVisible(),
  },
});

scenario('guided-setup-key', {
  hash: '#/settings',
  act: async (page) => {
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value) => { window.setupCopied = value; } } }));
    await page.getByRole('button', { name: 'Generate dashboard key' }).click();
    await page.getByRole('button', { name: 'Copy private unlock link' }).click();
    await page.reload({ waitUntil: 'networkidle' });
  },
  expect: {
    'key persists without regeneration': async (p) => (await p.getByRole('button', { name: 'Generate dashboard key' }).count()) === 0 && (await p.evaluate(() => localStorage.getItem('kp7.dataKey')?.length)) === 43,
    'key is masked': async (p) => (await p.locator('#setup-dashboard-key').getAttribute('type')) === 'password',
    'Pages source is explained': (p) => text(p, 'GitHub Actions'),
    'original food and training links provided': async (p) => (await p.getByRole('link', { name: 'Meal Log', exact: true }).getAttribute('href')).endsWith('4ff20876820c468f8e1c8b5ce430028c') && (await p.getByRole('link', { name: 'Training & Progress', exact: true }).count()) === 1,
    'no live-sync success claimed': (p) => text(p, 'Live connection not verified yet'),
  },
});

scenario('guided-setup-existing-key', {
  hash: '#/settings',
  encrypted: enc,
  storage: { 'kp7.dataKey': key },
  act: async (page) => {
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value) => { window.setupCopied = value; } } }));
    await page.getByRole('button', { name: 'Copy private unlock link' }).click();
  },
  expect: {
    'existing key is not replaced': async (p) => (await p.evaluate(() => localStorage.getItem('kp7.dataKey'))) === key && (await p.getByRole('button', { name: 'Generate dashboard key' }).count()) === 0,
    'unlock link uses the production site, not the preview origin': async (p) => (await p.evaluate(() => window.setupCopied)) === `https://kevin7patel.github.io/kp7/#k=${key}`,
    'Notion API payload is verified': (p) => text(p, 'Live Notion data loaded'),
  },
});

scenario('guided-setup-clipboard-denied', {
  hash: '#/settings',
  storage: { 'kp7.dataKey': key },
  act: async (page) => {
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('blocked'); } } }));
    await page.getByRole('button', { name: 'Copy dashboard key' }).click();
  },
  expect: { 'manual copy fallback is explained': (p) => text(p, 'Clipboard access is unavailable') },
});

scenario('offline-after-load', {
  plain: withCaptured(hoursAgo(0.1)),
  act: async (page, ctx) => {
    await ctx.route('**/data/dashboard.json*', (r) => r.abort('internetdisconnected'));
    await page.getByRole('button', { name: 'Sync now' }).click();
    await page.waitForTimeout(800);
  },
  expect: {
    'pill says Offline': async (p) => /Offline/.test(await pill(p)),
    'cached data still shown': async (p) => (await p.locator('section[aria-label="Overdue"] .value').innerText()).trim() === '1',
  },
});

scenario('sync-now-hosted-no-token', {
  encrypted: enc,
  storage: { 'kp7.dataKey': key },
  act: async (page) => {
    await page.getByRole('button', { name: 'Sync now' }).click();
    await page.waitForTimeout(800);
  },
  expect: { 'explains refresh vs schedule': (p) => text(p, 'Notion is synced every 30 minutes') },
});

scenario('provenance-popover', {
  plain: withCaptured(hoursAgo(0.1)),
  act: async (page) => {
    await page.locator('section[aria-label="Waiting"] .chip').click();
  },
  expect: {
    'shows source': (p) => text(p, 'Notion · Tasks'),
    'shows calculation': (p) => text(p, 'Active tasks whose status is Waiting'),
  },
});

const manyTasks = Array.from({ length: 201 }, (_, i) => ({
  ...live.entities.tasks[0],
  id: `row-${i}`,
  title: `Example task ${String(i).padStart(3, '0')}`,
  url: `https://example.invalid/${i}`,
  due: null,
}));
scenario('long-task-list', {
  hash: '#/tasks',
  plain: { ...live, entities: { ...live.entities, tasks: manyTasks } },
  expect: {
    'all task links are in the accessibility tree before scrolling': async (p) => {
      const session = await p.context().newCDPSession(p);
      const { nodes } = await session.send('Accessibility.getFullAXTree');
      await session.detach();
      return nodes.filter((n) => n.role?.value === 'link' && n.name?.value.startsWith('Example task ')).length === manyTasks.length;
    },
    'Find reaches the last offscreen title': (p) => p.evaluate(() => window.find('Example task 200')),
    'Tab reaches the last link': async (p) => {
      await p.getByRole('link', { name: 'Example task 199' }).focus();
      await p.keyboard.press('Tab');
      return p.evaluate(() => document.activeElement?.getAttribute('title') === 'Example task 200');
    },
    'search and clear restore every result': async (p) => {
      const search = p.getByRole('searchbox', { name: 'Search tasks' });
      const links = p.getByRole('link', { name: /Example task/ });
      await search.fill('task 200');
      if ((await links.count()) !== 1) return false;
      await search.clear();
      return (await links.count()) === manyTasks.length;
    },
  },
});

scenario('theme-persists', {
  plain: withCaptured(hoursAgo(0.1)),
  act: async (page) => {
    await page.getByRole('button', { name: /Switch to dark mode|Switch to light mode/ }).click();
    await page.reload({ waitUntil: 'domcontentloaded' });
  },
  expect: {
    'data-theme applied before app mounts': async (p) => (await p.evaluate(() => document.documentElement.getAttribute('data-theme'))) === 'dark',
  },
});

scenario('mobile-navigation', {
  plain: withCaptured(hoursAgo(0.1)),
  viewport: { width: 390, height: 844 },
  act: async (page) => {
    await page.locator('.tabbar').getByRole('link', { name: 'Goals' }).click();
    await page.waitForTimeout(300);
  },
  expect: {
    'routed to goals': async (p) => (await p.evaluate(() => location.hash)) === '#/goals',
    'tab marked current': async (p) => (await p.locator('.tabbar a[aria-current="page"]').innerText()).includes('Goals'),
    'projects listed first': (p) => text(p, 'Lobby refresh'),
    'undated project says so': (p) => text(p, 'No target date'),
    'unconfirmed goals excluded': (p) => text(p, 'Goals Tracker excluded for now'),
    'excluded goal not shown as a goal': async (p) => (await p.locator('.goal').count()) === 0,
  },
});

scenario('area-filter', {
  plain: withCaptured(hoursAgo(0.1)),
  act: async (page) => {
    await page.getByRole('group', { name: 'Area filter' }).getByRole('button', { name: 'Hotels' }).click();
  },
  expect: {
    'hotel overdue task kept': async (p) => (await p.locator('section[aria-label="Overdue"] .value').innerText()).trim() === '1',
    'personal task filtered out': async (p) => !(await p.getByText('Afternoon call').first().isVisible().catch(() => false)),
    'unclassified task filtered out': async (p) => !(await p.getByText('Morning thing').first().isVisible().catch(() => false)),
  },
});

// A controlling service worker can bypass Playwright routes. Give each scenario a
// loopback origin serving the built app and only that scenario's invented data.
async function fixtureServer(onData) {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, base).pathname;
    if (path === '/data/dashboard.enc.json') return onData(res);
    if (path.startsWith('/data/')) return res.writeHead(404).end();
    const asset = await fetch(new URL(path, base));
    res.writeHead(asset.status, { 'content-type': asset.headers.get('content-type') ?? 'application/octet-stream' });
    res.end(Buffer.from(await asset.arrayBuffer()));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => { server.close(); server.closeAllConnections(); } };
}

const sendEnvelope = (res, env) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(env));
const savedCopy = (name, { env, reply, viewport = { width: 1280, height: 860 }, theme = 'light', act, checks }) =>
  queue.push(async () => {
    const ctx = await browser.newContext({ viewport, colorScheme: theme, timezoneId: 'America/Chicago' });
    const failures = [];
    const held = [];
    let onData = (res) => sendEnvelope(res, env);
    const site = await fixtureServer((res) => onData(res));
    try {
      await ctx.addInitScript((k) => localStorage.setItem('kp7.dataKey', k), key);
      await ctx.route('https://api.github.com/**', (r) => r.fulfill(json({ workflow_runs: [] })));
      const page = await ctx.newPage();
      page.on('pageerror', (e) => failures.push(`page error: ${e}`));
      await page.goto(site.url + '#/today', { waitUntil: 'networkidle' });
      await page.waitForFunction(async () => !!(await caches.match(new URL('data/dashboard.enc.json', location.href).href, { cacheName: 'kp7-data-v2' })));
      onData = (res) => (reply ? reply(res) : held.push(res));
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('main .grid').first().waitFor({ timeout: 8000 });
      if (act) await act(page, held, ctx);
      for (const [label, fn] of Object.entries(checks)) if (!(await Promise.resolve(fn(page)).catch(() => false))) failures.push(label);
      await page.screenshot({ path: `${out}/${name}.png`, animations: 'disabled' });
    } finally {
      site.close();
      await ctx.close();
    }
    return { name, ok: failures.length === 0, failures };
  });
const overdueShown = async (p) => (await p.locator('section[aria-label="Overdue"] .value').innerText()).trim() === '1';
/** The plain-JSON (v1) envelope, which the app still reads; this script runs without a TypeScript loader. */
async function fixtureAt(iso) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aes = await crypto.subtle.importKey('raw', Buffer.from(key, 'base64url'), 'AES-GCM', false, ['encrypt']);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, Buffer.from(JSON.stringify(withCaptured(iso))));
  return { v: 1, alg: 'AES-256-GCM', iv: Buffer.from(iv).toString('base64url'), ct: Buffer.from(ct).toString('base64url'), generatedAt: iso };
}
const FRESH = await fixtureAt(hoursAgo(0.5));
const OLD = await fixtureAt(hoursAgo(20));
const NEWER = await fixtureAt(new Date().toISOString());

savedCopy('service-worker-offline', {
  env: FRESH,
  reply: (res) => sendEnvelope(res, FRESH),
  act: async (page, held, ctx) => {
    await page.waitForLoadState('networkidle');
    await ctx.setOffline(true);
    await page.getByRole('button', { name: 'Sync now' }).click();
    await page.locator('.sync-label').filter({ hasText: 'Offline' }).waitFor();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('.sync-label').filter({ hasText: 'Offline' }).waitFor();
  },
  checks: { 'app shell loaded offline': (p) => p.locator('.sidebar').isVisible(), 'cached data shown': overdueShown },
});

for (const theme of ['light', 'dark']) {
  savedCopy(`checking-desktop-${theme}`, {
    env: FRESH,
    theme,
    checks: { 'pill says Checking with the real age': async (p) => /Checking… · 3\dm ago/.test(await pill(p)), 'never Synced': async (p) => !/Synced/.test(await pill(p)), 'saved data shown': overdueShown },
  });
  savedCopy(`checking-mobile-${theme}`, {
    env: FRESH,
    theme,
    viewport: { width: 375, height: 667 },
    checks: {
      'Checking and age visible': (p) => p.locator('.topbar .sub.mobile-only').filter({ hasText: /Checking… · 3\dm ago/ }).isVisible(),
      'saved data shown': overdueShown,
      'no horizontal overflow': (p) => p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    },
  });
}
savedCopy('checking-stale', {
  env: OLD,
  checks: { 'pill says Checking': async (p) => /Checking…/.test(await pill(p)), 'stale banner stays': (p) => text(p, 'This saved copy is 20h old') },
});
async function waitForRequests(held, count) {
  for (let i = 0; i < 200 && held.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 25));
  if (held.length < count) throw new Error(`Expected ${count} dashboard requests, saw ${held.length}`);
}
savedCopy('checking-then-synced', {
  env: OLD,
  act: async (page, held) => {
    await waitForRequests(held, 1);
    sendEnvelope(held[0], NEWER);
    await page.locator('.sync-label').filter({ hasText: 'Synced' }).waitFor();
  },
  checks: { 'ends Synced': async (p) => /Synced · just now/.test(await pill(p)), 'stale banner gone': async (p) => (await p.locator('.banner').count()) === 0 },
});
savedCopy('checking-then-offline', {
  env: FRESH,
  reply: (res) => res.destroy(),
  act: (p) => p.locator('.sync-label').filter({ hasText: 'Offline' }).waitFor(),
  checks: { 'pill says Offline': async (p) => /Offline/.test(await pill(p)), 'saved data shown': overdueShown },
});
savedCopy('saved-newer-format', {
  env: FRESH,
  reply: (res) => sendEnvelope(res, { ...NEWER, v: 3 }),
  act: (p) => p.getByRole('button', { name: 'Reload' }).waitFor(),
  checks: { 'asks for a reload': (p) => p.getByRole('button', { name: 'Reload' }).isVisible(), 'saved data shown': overdueShown },
});
savedCopy('overlapping-loads', {
  env: OLD,
  act: async (page, held) => {
    await waitForRequests(held, 1);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await waitForRequests(held, 2);
    sendEnvelope(held[1], NEWER);
    await page.locator('.sync-label').filter({ hasText: 'Synced' }).waitFor();
    sendEnvelope(held[0], OLD); // the older request answers last
    await page.waitForTimeout(500);
  },
  checks: { 'newer result stays': async (p) => /Synced · just now/.test(await pill(p)) },
});

// New data published while the app stays open: the hash check finds it, and costs nothing else.
queue.push(async () => {
  const ctx = await browser.newContext({ timezoneId: 'America/Chicago', serviceWorkers: 'block' });
  const failures = [];
  const seen = { hash: 0, payload: 0, github: 0 };
  let site = { hash: 'a'.repeat(64), env: { ...OLD, contentHmac: 'a'.repeat(64) } };
  try {
    await ctx.addInitScript((k) => localStorage.setItem('kp7.dataKey', k), key);
    await ctx.route('**/data/dashboard.json*', (r) => r.fulfill(notFound));
    await ctx.route('**/data/content.hmac*', (r) => (seen.hash++, r.fulfill({ contentType: 'text/plain', body: site.hash })));
    await ctx.route('**/data/dashboard.enc.json*', (r) => (seen.payload++, r.fulfill(json(site.env))));
    await ctx.route('https://api.github.com/**', (r) => (seen.github++, r.fulfill(json({ workflow_runs: [] }))));
    const page = await ctx.newPage();
    await page.clock.install();
    await page.goto(`${base}#/today`, { waitUntil: 'networkidle' });
    const minutes = async (n) => {
      for (let i = 0; i < n; i++) {
        await page.clock.runFor(60_000);
        await page.waitForTimeout(60); // real time for the intercepted requests
      }
    };
    const expectSeen = (label, want) => JSON.stringify(seen) === JSON.stringify(want) || failures.push(`${label}: ${JSON.stringify(seen)}`);
    await minutes(5);
    expectSeen('unchanged data asks only for the hash', { hash: 5, payload: 1, github: 1 });
    site = { hash: 'b'.repeat(64), env: site.env }; // the payload still lags its hash
    await minutes(5);
    expectSeen('a lagging payload is downloaded once', { hash: 11, payload: 2, github: 2 });
    site = { hash: 'c'.repeat(64), env: { ...NEWER, contentHmac: 'c'.repeat(64) } };
    await minutes(1);
    if (!/Synced/.test(await pill(page))) failures.push('new data not shown within a minute');
    expectSeen('new data is downloaded once', { hash: 13, payload: 3, github: 3 });
    await page.screenshot({ path: `${out}/new-data-while-open.png` });
  } finally {
    await ctx.close();
  }
  return { name: 'new-data-while-open', ok: failures.length === 0, failures };
});

const results = [];
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    while (next < queue.length) {
      const i = next++;
      results[i] = await queue[i]();
    }
  }),
);

await browser.close();
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ` — ${r.failures.join('; ')}`}`);
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `${failed} scenario(s) failed` : `All ${results.length} state scenarios passed`);
process.exit(failed ? 1 : 0);
