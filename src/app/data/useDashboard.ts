/**
 * Dashboard API/state: loads the latest payload (plain in local mode, encrypted on
 * static hosting), refreshes on focus / interval / reconnect, exposes "Sync now",
 * and derives an honest freshness state. It never writes to Notion.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { dashboardConfig } from '../../../config/dashboard.config';
import { DecryptError, decryptJson, isPlausibleKey, type DecryptFailure } from '../../shared/crypto';
import { deviceTimezone, minutesSince } from '../../shared/dates';
import type { DashboardPayload } from '../../shared/types';
import { demoPayload } from '../../metrics/demo';
import { fetchDashboardResource, newerHash } from './dashboardFetch';
import { dispatchSync, latestRun, waitForRun, type RunInfo } from './github';
import { createLoadOrder, fetchWithSaved, keepFirstEnvelope, needsNewerApp, readSavedEnvelope } from './savedCopy';
import { KEYS, store } from './storage';
import { UNREADABLE } from './unreadable';

export type LoadStatus = 'loading' | 'ready' | 'locked' | 'disconnected' | DecryptFailure;

export interface DashState {
  status: LoadStatus;
  payload: DashboardPayload | null;
  mode: 'plain' | 'encrypted' | 'demo' | null;
  /** When the network last confirmed the data. A saved copy never sets it. */
  fetchedAt: number | null;
  offline: boolean;
  /** Newer data is published in a format this open app cannot read. */
  needsReload: boolean;
  lastRun: RunInfo | null;
  syncing: boolean;
  message: { kind: 'info' | 'error'; text: string } | null;
}

export function useDashboard() {
  const [state, setState] = useState<DashState>({ status: 'loading', payload: null, mode: null, fetchedAt: null, offline: false, needsReload: false, lastRun: null, syncing: false, message: null });
  const [demo, setDemoState] = useState(() => store.get(KEYS.demo) === '1' || new URLSearchParams(location.search).has('demo'));
  const fetchedAtRef = useRef<number | null>(null);
  const modeRef = useRef<'plain' | 'encrypted' | null>(null);
  const hasPayloadRef = useRef(false);
  const lastHmacRef = useRef<string | null>(null);
  const [order] = useState(createLoadOrder);

  const load = useCallback(
    async (opts: { silent?: boolean } = {}) => {
      const id = order.start();
      if (demo) {
        modeRef.current = null;
        hasPayloadRef.current = false;
        lastHmacRef.current = null;
        const now = Date.now();
        setState((s) => ({ ...s, status: 'ready', payload: demoPayload(new Date(), deviceTimezone()), mode: 'demo', fetchedAt: now, offline: false, needsReload: false }));
        fetchedAtRef.current = now;
        return;
      }
      if (!opts.silent) setState((s) => ({ ...s, status: s.payload ? s.status : 'loading' }));
      try {
        const refs = { mode: modeRef.current, hasPayload: hasPayloadRef.current, lastHmac: lastHmacRef.current };
        const savedKey = id === 1 ? store.get(KEYS.dataKey) : null; // first load only
        const saved = savedKey ? await readSavedEnvelope() : null;
        const { res, opened } =
          saved && savedKey
            ? await fetchWithSaved(refs, saved, {
                open: (env) => decryptJson<DashboardPayload>(env, savedKey),
                show: (payload, hmac) => {
                  if (!order.isCurrent(id)) return;
                  hasPayloadRef.current = true;
                  lastHmacRef.current = hmac;
                  setState((s) => ({ ...s, status: 'ready', payload, mode: 'encrypted', offline: false }));
                },
              })
            : { res: await fetchDashboardResource(refs), opened: null };
        if (!order.answer(id)) return; // a later load already answered, or the key or demo mode changed

        // The service worker's offline fallback is not a confirmation.
        const confirmedAt = 'fromCache' in res && res.fromCache ? fetchedAtRef.current : Date.now();

        if (res.kind === 'plain') {
          modeRef.current = 'plain';
          hasPayloadRef.current = true;
          lastHmacRef.current = null;
          fetchedAtRef.current = confirmedAt;
          setState((s) => ({ ...s, status: 'ready', payload: res.data, mode: 'plain', fetchedAt: confirmedAt, offline: res.fromCache, needsReload: false }));
          return;
        }

        if (res.kind === 'unchanged') {
          modeRef.current = 'encrypted';
          fetchedAtRef.current = confirmedAt;
          setState((s) => ({ ...s, fetchedAt: confirmedAt, offline: res.fromCache, needsReload: false }));
          latestRun(store.get(KEYS.ghToken))
            .then((lastRun) => setState((s) => ({ ...s, lastRun })))
            .catch(() => undefined);
          return;
        }

        if (res.kind === 'disconnected') {
          modeRef.current = null;
          hasPayloadRef.current = false;
          lastHmacRef.current = null;
          setState((s) => ({ ...s, status: 'disconnected', payload: null, mode: null, offline: false }));
          return;
        }

        modeRef.current = 'encrypted';
        const key = store.get(KEYS.dataKey);
        if (!key) {
          hasPayloadRef.current = false;
          lastHmacRef.current = null;
          setState((s) => ({ ...s, status: 'locked', payload: null, mode: 'encrypted', offline: false }));
          return;
        }
        if (needsNewerApp(res.data) && hasPayloadRef.current) {
          setState((s) => ({ ...s, needsReload: true, offline: res.fromCache }));
          return;
        }
        const payload = opened ?? (await decryptJson<DashboardPayload>(res.data, key));
        if (!order.isCurrent(id)) return;
        hasPayloadRef.current = true;
        lastHmacRef.current = res.hmac;
        fetchedAtRef.current = confirmedAt;
        setState((s) => ({ ...s, status: 'ready', payload, mode: 'encrypted', fetchedAt: confirmedAt, offline: res.fromCache, needsReload: false }));
        void keepFirstEnvelope(res.data);
        latestRun(store.get(KEYS.ghToken))
          .then((lastRun) => setState((s) => ({ ...s, lastRun })))
          .catch(() => undefined);
      } catch (err) {
        if (err instanceof DecryptError) {
          if (!order.isCurrent(id)) return;
          hasPayloadRef.current = false;
          lastHmacRef.current = null;
          setState((s) => ({ ...s, status: err.reason, payload: null }));
          return;
        }
        if (!order.failureCounts(id)) return;
        // Network failure: keep whatever we have and say so.
        setState((s) => ({ ...s, status: s.payload ? 'ready' : 'disconnected', offline: true }));
      }
    },
    [demo, order],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Refresh when the app is revisited, periodically while open, and on reconnect.
  useEffect(() => {
    const stale = () => fetchedAtRef.current === null || Date.now() - fetchedAtRef.current > dashboardConfig.refresh.onFocusAfterMinutes * 60_000;
    const onVisible = () => document.visibilityState === 'visible' && stale() && void load({ silent: true });
    const onOnline = () => void load({ silent: true });
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    const timer = window.setInterval(() => document.visibilityState === 'visible' && void load({ silent: true }), dashboardConfig.refresh.whileOpenEveryMinutes * 60_000);
    // Each published hash triggers one refresh, so a payload that lags its hash or cannot be
    // read is not downloaded every minute. It never calls the rate-limited GitHub API itself.
    let tried: string | null = null;
    const checkHash = async () => {
      const shown = lastHmacRef.current;
      if (document.visibilityState !== 'visible' || !shown) return;
      const found = await newerHash(shown);
      if (!found || found === tried || lastHmacRef.current !== shown) return;
      tried = found;
      void load({ silent: true });
    };
    const hashTimer = window.setInterval(() => void checkHash(), dashboardConfig.refresh.hashCheckEveryMinutes * 60_000);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      window.clearInterval(timer);
      window.clearInterval(hashTimer);
    };
  }, [load]);

  const syncNow = useCallback(async () => {
    setState((s) => ({ ...s, syncing: true, message: null }));
    try {
      if (demo) {
        await load();
        setState((s) => ({ ...s, message: { kind: 'info', text: 'Demo data regenerated.' } }));
      } else if (import.meta.env.DEV) {
        // Local mode: run the real pipeline on this machine (vite dev middleware).
        const res = await fetch('api/sync', { method: 'POST' });
        const status = (await res.json()) as { ok: boolean; error?: { message: string } | null };
        await load({ silent: true });
        setState((s) => ({ ...s, message: status.ok ? { kind: 'info', text: 'Synced from Notion just now.' } : { kind: 'error', text: `Sync failed: ${status.error?.message ?? 'unknown error'}` } }));
      } else {
        const token = store.get(KEYS.ghToken);
        if (token) {
          const started = Date.now();
          await dispatchSync(token);
          setState((s) => ({ ...s, message: { kind: 'info', text: 'Notion sync started on GitHub Actions…' } }));
          const run = await waitForRun(token, started, (lastRun) => lastRun && setState((s) => ({ ...s, lastRun })));
          await load({ silent: true });
          setState((s) => ({
            ...s,
            lastRun: run ?? s.lastRun,
            message:
              run?.conclusion === 'success'
                ? { kind: 'info', text: 'Synced from Notion just now.' }
                : run
                  ? { kind: 'error', text: `Sync run ${run.conclusion}. See GitHub Actions for details.` }
                  : { kind: 'info', text: 'Sync is still running — data will refresh automatically.' },
          }));
        } else {
          await load({ silent: true });
          setState((s) => ({ ...s, message: { kind: 'info', text: 'Refreshed the latest published data. Notion is synced every 30 minutes; add a GitHub token in Settings to trigger a sync on demand.' } }));
        }
      }
    } catch (err) {
      setState((s) => ({ ...s, message: { kind: 'error', text: (err as Error).message } }));
    } finally {
      setState((s) => ({ ...s, syncing: false }));
    }
  }, [demo, load]);

  const setKey = useCallback(
    (key: string | null) => {
      if (key && !isPlausibleKey(key)) throw new Error('That does not look like a dashboard key (32-byte base64url).');
      order.discardInFlight();
      lastHmacRef.current = null;
      store.set(KEYS.dataKey, key);
      if (modeRef.current !== 'plain' && !demo) {
        // Never leave the previous key's data visible if the next request stalls or fails.
        hasPayloadRef.current = false;
        fetchedAtRef.current = null;
        setState((s) => ({ ...s, status: key ? 'loading' : 'locked', payload: null, fetchedAt: null, needsReload: false }));
      }
      void load();
    },
    [demo, load, order],
  );

  const setDemo = useCallback((on: boolean) => {
    order.discardInFlight();
    lastHmacRef.current = null;
    modeRef.current = null;
    hasPayloadRef.current = false;
    store.set(KEYS.demo, on ? '1' : null);
    setDemoState(on);
  }, [order]);

  const dismissMessage = useCallback(() => setState((s) => ({ ...s, message: null })), []);

  return { state, demo, setDemo, load, syncNow, setKey, dismissMessage };
}

export type SyncKind = 'live' | 'snapshot' | 'stale' | 'error' | 'offline' | 'locked' | 'demo' | 'syncing' | 'loading' | 'checking';

export interface SyncView {
  kind: SyncKind;
  label: string;
  lastSynced: string | null;
  detail: string;
  /** A saved copy is on screen and the network has not answered yet. */
  checking?: boolean;
}

/** Honest freshness: "last synced" is when Notion was actually read, never when the page loaded. */
export function syncView(s: DashState, now: Date): SyncView {
  const view = settledView(s, now);
  // Only the network sets fetchedAt, so until it answers a saved copy is never called synced.
  const checking = s.payload !== null && s.status === 'ready' && s.fetchedAt === null && !s.offline && !s.needsReload && !s.syncing;
  if (!checking) return view;
  if (view.kind === 'live') return { ...view, kind: 'checking', label: 'Checking…', detail: 'Showing the saved copy while checking for newer data.', checking };
  // A saved copy says nothing about recent syncs, only how old it is.
  if (view.kind === 'stale' && view.lastSynced) return { ...view, detail: `This saved copy is ${Math.round(minutesSince(view.lastSynced, now) / 60)}h old. Checking for newer data.`, checking };
  return { ...view, detail: `${view.detail} Checking for newer data.`, checking };
}

function settledView(s: DashState, now: Date): SyncView {
  if (s.syncing) return { kind: 'syncing', label: 'Syncing…', lastSynced: null, detail: 'Sync in progress' };
  if (s.status === 'loading') return { kind: 'loading', label: 'Loading…', lastSynced: null, detail: '' };
  if (s.status === 'locked' || s.status === 'badkey') return { kind: 'locked', label: 'Locked', lastSynced: null, detail: 'Enter your dashboard key to unlock data.' };
  if (s.status === 'oldbrowser' || s.status === 'oldapp' || s.status === 'baddata') return { kind: 'error', label: UNREADABLE[s.status].label, lastSynced: null, detail: UNREADABLE[s.status].detail };
  if (!s.payload) return { kind: 'error', label: 'Not connected', lastSynced: null, detail: 'No published data was found.' };
  if (s.mode === 'demo') return { kind: 'demo', label: 'Demo data', lastSynced: null, detail: 'Synthetic data for previewing visuals.' };

  const p = s.payload;
  let last = p.source.capturedAt;
  const run = s.lastRun;
  if (p.source.kind === 'notion-api' && run?.conclusion === 'success' && Date.parse(run.updatedAt) > Date.parse(last)) last = run.updatedAt;
  const age = minutesSince(last, now);
  const failed = p.source.kind === 'notion-api' && run?.status === 'completed' && run.conclusion === 'failure' && Date.parse(run.updatedAt) > Date.parse(p.source.capturedAt);

  if (s.needsReload) return { kind: 'error', label: 'Reload needed', lastSynced: last, detail: 'Newer data is published in a format this open version cannot read. Reload to update. Showing the last copy it could read.' };
  if (failed) return { kind: 'error', label: 'Sync failing', lastSynced: last, detail: 'The latest scheduled Notion sync failed; showing the last good data.' };
  if (s.offline) return { kind: 'offline', label: 'Offline', lastSynced: last, detail: 'Could not reach the server; showing cached data.' };
  if (p.source.kind === 'notion-mcp-snapshot') return { kind: age > dashboardConfig.freshness.staleAfterMinutes ? 'stale' : 'snapshot', label: 'Snapshot', lastSynced: last, detail: p.source.coverage === 'metadata-only' ? 'Titles-only snapshot captured through the Notion connector. Live sync starts once the Notion token is configured.' : 'Point-in-time Notion values captured through the Notion connector, not a live sync. Live sync starts once the Notion token is configured.' };
  if (age > dashboardConfig.freshness.staleAfterMinutes) return { kind: 'stale', label: 'Stale', lastSynced: last, detail: `No successful sync in ${Math.round(age / 60)}h. It is scheduled every 30 min, but GitHub can run scheduled jobs hours late.` };
  return { kind: 'live', label: 'Synced', lastSynced: last, detail: 'Synced from Notion.' };
}
