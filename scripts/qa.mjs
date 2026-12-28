// One-command visual QA: starts vite preview, runs screenshots (--demo) and optionally states,
// then cleanly terminates the preview server.
// Usage:
//   npm run qa
//   node scripts/qa.mjs -- --routes=today --viewports=desktop-1440 --themes=dark
//   node scripts/qa.mjs --with-states
import { existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';

const rawArgs = process.argv.slice(2);
const withStates = rawArgs.includes('--with-states');
const screenshotArgs = rawArgs.filter((a) => a !== '--with-states' && a !== '--');

if (!existsSync('dist/index.html')) {
  const build = spawnSync('npm', ['run', 'build'], { stdio: 'inherit' });
  if (build.status !== 0) process.exit(build.status ?? 1);
}

const port = process.env.QA_PORT || '4173';
const baseUrl = `http://localhost:${port}/`;
const server = spawn('npx', ['vite', 'preview', '--port', port, '--strictPort'], {
  stdio: ['ignore', 'pipe', 'pipe'],
});

async function waitReady(url, tries = 40) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      // keep waiting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

let exitCode = 0;
try {
  const ok = await waitReady(baseUrl);
  if (!ok) {
    console.error(`vite preview did not become ready at ${baseUrl}`);
    exitCode = 1;
  } else {
    const args = ['scripts/screenshots.mjs', baseUrl, '--demo', ...screenshotArgs];
    const r1 = spawnSync('node', args, { stdio: 'inherit' });
    if (r1.status !== 0) exitCode = r1.status ?? 1;

    if (exitCode === 0 && withStates) {
      const r2 = spawnSync('npx', ['tsx', 'scripts/make-fixtures.ts'], { stdio: 'inherit' });
      const r3 = r2.status === 0 ? spawnSync('node', ['scripts/states.mjs', baseUrl], { stdio: 'inherit' }) : r2;
      if (r3.status !== 0) exitCode = r3.status ?? 1;
    }
  }
} finally {
  server.kill('SIGTERM');
}

process.exit(exitCode);
