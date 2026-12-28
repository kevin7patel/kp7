/**
 * Saved-copy strategy: a return visit opens the encrypted envelope the service worker already
 * stored while the normal fetch runs, and the network's answer always replaces it.
 * Only ciphertext is ever stored; the opened payload lives in memory.
 */
import type { DashboardPayload, EncryptedEnvelope } from '../../shared/types';
import { fetchDashboardResource, parseHmac, type FetchStrategyResult, type FetchStrategyState } from './dashboardFetch';

/** Must equal DATA in public/sw.js (tests/saved-copy.test.ts checks it). */
export const DATA_CACHE = 'kp7-data-v2';
const PAYLOAD_VERSION: DashboardPayload['schemaVersion'] = 1;
const NEWEST_READABLE_ENVELOPE = 2;

const envelopeUrl = () => new URL('data/dashboard.enc.json', location.href.split(/[?#]/)[0]).href;

/** Null unless the service worker controls this page, so a first visit does no extra work. */
export async function readSavedEnvelope(): Promise<EncryptedEnvelope | null> {
  try {
    if (!navigator.serviceWorker?.controller) return null;
    const hit = await caches.match(envelopeUrl(), { cacheName: DATA_CACHE });
    return hit ? ((await hit.json()) as EncryptedEnvelope) : null;
  } catch {
    return null;
  }
}

/**
 * The first visit's data usually arrives before the service worker takes control, so nothing saves it.
 * Save it from here, but never replace a copy that already exists.
 */
export async function keepFirstEnvelope(env: EncryptedEnvelope): Promise<void> {
  try {
    if (!navigator.serviceWorker) return;
    await navigator.serviceWorker.ready;
    const cache = await caches.open(DATA_CACHE);
    if (await cache.match(envelopeUrl())) return;
    await cache.put(envelopeUrl(), new Response(JSON.stringify(env), { headers: { 'content-type': 'application/json' } }));
  } catch {
    /* storage unavailable: the next visit simply loads from the network */
  }
}

/** Published by a newer pipeline than this open app understands; the key is not the problem. */
export function needsNewerApp(env: EncryptedEnvelope): boolean {
  return typeof env.v === 'number' && env.v > NEWEST_READABLE_ENVELOPE;
}

/**
 * Shows the saved envelope while the network runs, and returns the network's answer.
 * `opened` is set when that answer is the very ciphertext already opened here, to skip a second decrypt.
 */
export async function fetchWithSaved(
  state: FetchStrategyState,
  saved: EncryptedEnvelope,
  io: {
    open: (env: EncryptedEnvelope) => Promise<DashboardPayload>;
    show: (payload: DashboardPayload, hmac: string | null) => void;
    fetchResource?: (state: FetchStrategyState) => Promise<FetchStrategyResult>;
  },
): Promise<{ res: FetchStrategyResult; opened: DashboardPayload | null }> {
  const fetchResource = io.fetchResource ?? fetchDashboardResource;
  const hmac = parseHmac(saved.contentHmac);
  let answered = false;
  // Never rejects: a damaged, foreign or outdated copy is ignored and the network decides.
  const opening = io.open(saved).then(
    (payload) => {
      if (payload?.schemaVersion !== PAYLOAD_VERSION) return null;
      if (!answered) io.show(payload, hmac);
      return payload;
    },
    () => null,
  );

  let res: FetchStrategyResult;
  try {
    res = await fetchResource({ ...state, hasPayload: true, lastHmac: hmac });
    // "Unchanged" only means something if the saved copy opened; otherwise download in full.
    if (res.kind === 'unchanged' && !(await opening)) res = await fetchResource(state);
    // A format this app can't read: let the saved copy land first, so there is something to keep.
    if (res.kind === 'encrypted' && needsNewerApp(res.data)) await opening;
  } catch (err) {
    await opening; // the request failed, so the saved copy is what stays on screen
    throw err;
  }
  answered = true;
  const same = res.kind === 'encrypted' && res.data.v === saved.v && res.data.alg === saved.alg && res.data.iv === saved.iv && res.data.ct === saved.ct;
  return { res, opened: same ? await opening : null };
}

/**
 * Loads overlap (focus, reconnect, timer, Sync now). Each takes a number; once a load has answered,
 * older ones are ignored. Loads never wait for each other, so a hung request blocks nothing.
 */
export function createLoadOrder() {
  let started = 0;
  let answered = 0;
  let discarded = 0;
  const isCurrent = (id: number) => id > discarded && id >= answered;
  return {
    start: () => ++started,
    isCurrent,
    /** Call right before applying an answer; false means a newer one is already applied. */
    answer(id: number): boolean {
      if (!isCurrent(id)) return false;
      answered = id;
      return true;
    },
    /** A failure only counts for the newest load; otherwise a later request is still being checked. */
    failureCounts: (id: number) => isCurrent(id) && id === started,
    /** Key or demo mode changed: nothing already in flight may land. */
    discardInFlight() {
      discarded = started;
    },
  };
}
