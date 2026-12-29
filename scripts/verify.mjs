// npm run verify: lint, typecheck, knip, tests, the production bundle and the privacy scan, all at once.
// Same checks as running them one by one (`npm run build` is `tsc -b && vite build`, so typecheck
// + bundle covers it without running tsc twice). Every check finishes and prints its full log.
import { spawn } from 'node:child_process';

const checks = { lint: 'npm run lint', typecheck: 'npm run typecheck', knip: 'npm run knip', test: 'npm test', build: 'npx --no-install vite build', privacy: 'npm run check:privacy' };
const seconds = (since) => `${((Date.now() - since) / 1000).toFixed(1)}s`;
const start = Date.now();

const results = await Promise.all(
  Object.entries(checks).map(
    ([name, command]) =>
      new Promise((done) => {
        const child = spawn(command, { shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let log = '';
        child.stdout.on('data', (d) => (log += d));
        child.stderr.on('data', (d) => (log += d));
        child.on('error', (e) => (log += String(e)));
        child.on('close', (code) => {
          console.log(`\n=== ${name}: ${code === 0 ? 'passed' : 'FAILED'} (${seconds(start)}) ===\n${log.trim()}`);
          done({ name, ok: code === 0 });
        });
      }),
  ),
);

const failed = results.filter((r) => !r.ok).map((r) => r.name);
console.log(failed.length ? `\nFAILED: ${failed.join(', ')} (${seconds(start)})` : `\nAll checks passed (${seconds(start)})`);
process.exit(failed.length ? 1 : 0);
