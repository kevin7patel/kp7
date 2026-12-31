/**
 * The service worker opens the app from its saved copy, so a new deploy would otherwise only show
 * on the next visit. Ask the worker which build is saved now and report when this page is older.
 * It never reloads by itself.
 */
import { useEffect, useState } from 'react';

/** True when the saved build no longer uses one of the files this page was started from. */
export function isOutdated(pageAssets: string[], savedAssets: unknown): boolean {
  return Array.isArray(savedAssets) && savedAssets.length > 0 && pageAssets.some((url) => !savedAssets.includes(url));
}

function pageAssets(): string[] {
  return Array.from(document.querySelectorAll('script[src], link[href]'))
    .map((el) => (el instanceof HTMLScriptElement ? el.src : (el as HTMLLinkElement).href))
    .filter((url) => url.includes('/assets/'));
}

const UPDATE_WAIT_MS = 8_000;

/** Reload into the newest build: one press must be enough, and Safari gives the worker no sign of a reload. */
export async function reloadApp(): Promise<void> {
  try {
    const worker = navigator.serviceWorker?.controller;
    if (worker) {
      await new Promise<void>((resolve) => {
        const { port1, port2 } = new MessageChannel();
        function finish() {
          clearTimeout(timer);
          port1.close();
          resolve();
        }
        const timer = setTimeout(finish, UPDATE_WAIT_MS);
        port1.onmessage = finish;
        try {
          worker.postMessage('kp7-update', [port2]);
        } catch {
          finish();
        }
      });
    }
  } finally {
    location.reload();
  }
}

const STARTED_AFTER_MS = 3_000;

/**
 * Tell the worker this build works, so it can come back if a later one crashes. A crash removes the
 * whole app, which cancels the report; index.html reports the crash. A missed report is harmless.
 */
export function useReportStarted(settled: boolean): void {
  useEffect(() => {
    if (!settled) return;
    const timer = setTimeout(() => {
      const script = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')?.src;
      if (script) navigator.serviceWorker?.controller?.postMessage({ type: 'kp7-started', script });
    }, STARTED_AFTER_MS);
    return () => clearTimeout(timer);
  }, [settled]);
}

export function useUpdateReady(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const sw = navigator.serviceWorker;
    const ask = () => document.visibilityState === 'visible' && sw.controller?.postMessage('kp7-shell?');
    const onMessage = (e: MessageEvent) => e.data?.type === 'kp7-shell' && setReady(isOutdated(pageAssets(), e.data.assets));
    sw.addEventListener('message', onMessage);
    document.addEventListener('visibilitychange', ask);
    ask();
    return () => {
      sw.removeEventListener('message', onMessage);
      document.removeEventListener('visibilitychange', ask);
    };
  }, []);
  return ready;
}
