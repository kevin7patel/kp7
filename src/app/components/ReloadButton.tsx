import { useState } from 'react';
import { reloadApp } from '../data/appUpdate';

/** Fetches the newest build before reloading, which can take a few seconds on a slow connection. */
export function ReloadButton({ className = 'btn' }: { className?: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      className={className}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void reloadApp();
      }}
    >
      {busy ? 'Updating…' : 'Reload'}
    </button>
  );
}
