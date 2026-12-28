// Visual + behavioural verification against a running server (default: vite preview).
//   node scripts/screenshots.mjs [baseUrl] [--demo] [--routes=today,tasks] [--out=.artifacts/screenshots/x] [--viewports=desktop-1440,phone-390] [--jobs=4]
// Checks per page: console errors, horizontal overflow, and writes a screenshot.
// Viewport/theme combinations run in parallel. Animations are fast-forwarded to their end state instead of waited out.
import { existsSync, mkdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const base = args.find((a) => !a.startsWith('--')) ?? 'http://localhost:4173/';
const demo = args.includes('--demo');
const routes = (args.find((a) => a.startsWith('--routes='))?.split('=')[1] ?? 'today,tasks,progress,body/fitness,body/nutrition,body/health,goals,sources,settings').split(',');
const out = args.find((a) => a.startsWith('--out='))?.split('=')[1] ?? `.artifacts/screenshots/${demo ? 'demo' : 'real'}`;
const themes = (args.find((a) => a.startsWith('--themes='))?.split('=')[1] ?? 'light,dark').split(',');
const only = args.find((a) => a.startsWith('--viewports='))?.split('=')[1]?.split(',');
const key = args.find((a) => a.startsWith('--key='))?.split('=')[1];
const jobs = Math.max(1, Number(args.find((a) => a.startsWith('--jobs='))?.split('=')[1]) || Math.min(6, availableParallelism()));
mkdirSync(out, { recursive: true });

// Primary QA sizes per the visual-qa skill: 1440×900 desktop and 390×844 phone, plus a narrow breakpoint.
const viewports = [
  { name: 'desktop-1440', width: 1440, height: 900, mobile: false },
  { name: 'macbook-14', width: 1512, height: 982, mobile: false },
  { name: 'macbook-13', width: 1280, height: 800, mobile: false },
  { name: 'ipad', width: 820, height: 1180, mobile: true },
  { name: 'phone-390', width: 390, height: 844, mobile: true },
  { name: 'narrow-375', width: 375, height: 667, mobile: true },
].filter((v) => !only || only.includes(v.name));

const executablePath =
  process.env.CHROMIUM_PATH ||
  ['/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'].find((p) => existsSync(p));
const browser = await chromium.launch(executablePath ? { executablePath } : {});
/** Data loaded and fonts ready; entrance motion and count-ups (which start a frame later) jumped to their end state. */
async function settle(page) {
  await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'), undefined, { timeout: 10_000 });
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (let quiet = 0, tries = 0; quiet < 3 && tries < 60; tries++) {
      await new Promise((r) => requestAnimationFrame(r));
      const running = document.getAnimations().filter((a) => a.playState !== 'finished' && a.effect?.getComputedTiming().endTime !== Infinity);
      for (const a of running) a.finish();
      quiet = running.length ? 0 : quiet + 1;
    }
  });
}

async function capture({ vp, theme }) {
  const problems = [];
  const ctx = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    deviceScaleFactor: vp.mobile ? 2 : 1,
    isMobile: vp.mobile && vp.width < 800,
    hasTouch: vp.mobile,
    colorScheme: theme,
    timezoneId: 'America/Chicago',
    locale: 'en-US',
  });
  await ctx.addInitScript(
    ({ demo, key }) => {
      try {
        if (demo) localStorage.setItem('kp7.demo', '1');
        if (key) localStorage.setItem('kp7.dataKey', key);
      } catch {
        /* ignore */
      }
    },
    { demo, key },
  );
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(String(e)));
  for (const r of routes) {
    await page.goto(`${base}#/${r}`, { waitUntil: 'networkidle' });
    await settle(page);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (overflow > 1) problems.push(`${vp.name}/${theme}/${r}: horizontal overflow ${overflow}px`);
    const file = `${out}/${vp.name}-${theme}-${r.replace('/', '-')}.png`;
    await page.screenshot({ path: file, fullPage: true });
    if (vp.mobile) await page.screenshot({ path: file.replace('.png', '-viewport.png') });
  }
  if (errors.length) problems.push(`${vp.name}/${theme}: console errors: ${[...new Set(errors)].slice(0, 5).join(' | ')}`);
  await ctx.close();
  return problems;
}

const combos = viewports.flatMap((vp) => themes.map((theme) => ({ vp, theme })));
const found = [];
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(jobs, combos.length) }, async () => {
    while (next < combos.length) {
      const i = next++;
      found[i] = await capture(combos[i]);
    }
  }),
);
const problems = found.flat(); // same order as a serial run
await browser.close();
console.log(problems.length ? `PROBLEMS:\n${problems.join('\n')}` : `OK — ${viewports.length * themes.length * routes.length} screenshots in ${out}, no overflow, no console errors`);
process.exit(problems.length ? 1 : 0);
