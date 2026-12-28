import { useCallback, useEffect, useState } from 'react';
import { KEYS, store } from './data/storage';

type ThemePref = 'system' | 'light' | 'dark';

const META = { light: '#eef1f4', dark: '#07090c' };

function readThemePref(): ThemePref {
  const raw = store.get(KEYS.theme);
  return raw === 'light' || raw === 'dark' || raw === 'system' ? raw : 'system';
}

function resolved(pref: ThemePref): 'light' | 'dark' {
  if (pref !== 'system') return pref;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/** Applies the resolved theme to <html data-theme> (the inline script in index.html does this before first paint). */
function applyTheme(pref: ThemePref) {
  const mode = resolved(pref);
  document.documentElement.dataset.theme = mode;
  const color = META[mode];
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.setAttribute('content', color));
}

export function useTheme() {
  const [pref, setPref] = useState<ThemePref>(readThemePref);
  const [mode, setMode] = useState<'light' | 'dark'>(() => resolved(pref));

  useEffect(() => {
    applyTheme(pref);
    setMode(resolved(pref));
    if (pref !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      applyTheme('system');
      setMode(resolved('system'));
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [pref]);

  const set = useCallback((p: ThemePref) => {
    store.set(KEYS.theme, p === 'system' ? null : p);
    setPref(p);
  }, []);

  const toggle = useCallback(() => set(mode === 'dark' ? 'light' : 'dark'), [mode, set]);
  return { pref, mode, set, toggle };
}
