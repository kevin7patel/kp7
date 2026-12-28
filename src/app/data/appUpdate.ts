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
