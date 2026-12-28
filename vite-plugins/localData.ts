/**
 * Local mode for `npm run dev` / `npm run preview` on Kevin's machine:
 *   GET  /data/dashboard.json      ← .data/dashboard.json (plaintext, never leaves the machine)
 *   GET  /data/dashboard.enc.json  ← .data/publish/dashboard.enc.json
 *   POST /api/sync                 → runs the real pipeline (NOTION_TOKEN from env/.env)
 * KP7_MODE=encrypted|none simulates the hosted (encrypted) and disconnected states.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { Plugin } from 'vite';

type Next = (err?: unknown) => void;

/** Only the dashboard page itself may trigger a sync (blocks cross-site POSTs to localhost). */
function sameOrigin(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin') return false;
  const origin = req.headers.origin;
  if (!origin) return site === 'same-origin';
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function middleware(root: string) {
  const mode = process.env.KP7_MODE ?? 'plain';
  let syncing = false;
  return (req: IncomingMessage, res: ServerResponse, next: Next) => {
    const url = (req.url ?? '').split('?')[0]!;
    const send = (file: string) => {
      if (!existsSync(file)) {
        res.statusCode = 404;
        res.setHeader('content-type', 'text/plain');
        res.end('not found');
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.setHeader('cache-control', 'no-store');
      res.end(readFileSync(file));
    };
    if (url.endsWith('/data/dashboard.json')) return mode === 'plain' ? send(join(root, '.data', 'dashboard.json')) : send('/nonexistent');
    if (url.endsWith('/data/dashboard.enc.json')) return mode === 'none' ? send('/nonexistent') : send(join(root, '.data', 'publish', 'dashboard.enc.json'));
    if (url.endsWith('/api/sync') && req.method === 'POST') {
      res.setHeader('content-type', 'application/json');
      if (!sameOrigin(req)) {
        res.statusCode = 403;
        res.end(JSON.stringify({ ok: false, error: { code: 'forbidden', message: 'Sync can only be started from the dashboard itself.' } }));
        return;
      }
      if (syncing) {
        res.statusCode = 409;
        res.end(JSON.stringify({ ok: false, error: { code: 'busy', message: 'A sync is already running.' } }));
        return;
      }
      syncing = true;
      const startedAt = Date.now();
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/pipeline/run.ts'], { cwd: root, env: process.env, stdio: 'inherit' });
      let responded = false;
      const finish = (statusCode: number, body: Buffer | string) => {
        if (responded) return;
        responded = true;
        syncing = false;
        res.statusCode = statusCode;
        res.end(body);
      };
      child.on('error', (err) => {
        finish(500, JSON.stringify({ ok: false, error: { code: 'spawn_error', message: err.message } }));
      });
      child.on('exit', (code, signal) => {
        const status = join(root, '.data', 'status.json');
        if (code !== 0) {
          if (existsSync(status) && statSync(status).mtimeMs >= startedAt) {
            try {
              const raw = readFileSync(status);
              const parsed = JSON.parse(raw.toString('utf8')) as { ok?: boolean };
              if (parsed.ok === false) {
                finish(500, raw);
                return;
              }
            } catch {
              /* fall through to generic sync_failed error */
            }
          }
          finish(500, JSON.stringify({ ok: false, error: { code: 'sync_failed', message: `Sync exited with ${signal ? `signal ${signal}` : `code ${code}`}` } }));
          return;
        }
        finish(200, existsSync(status) ? readFileSync(status) : JSON.stringify({ ok: false, error: { message: 'No status written' } }));
      });
      return;
    }
    next();
  };
}

export function localData(): Plugin {
  return {
    name: 'kp7-local-data',
    configureServer(server) {
      server.middlewares.use(middleware(server.config.root));
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware(server.config.root));
    },
  };
}
