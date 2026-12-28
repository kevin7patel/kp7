import type { DecryptFailure } from '../../shared/crypto';

/** Copy for payloads that cannot be opened even though the saved key is not at fault. */
export const UNREADABLE: Record<Exclude<DecryptFailure, 'badkey'>, { label: string; title: string; detail: string }> = {
  oldbrowser: {
    label: 'Browser too old',
    title: 'This browser is too old to open the dashboard',
    detail: 'Update your browser, or the device software it comes with, then open the dashboard again.',
  },
  oldapp: {
    label: 'Update needed',
    title: 'Reload to update the dashboard',
    detail: 'The published data uses a newer format than the version of the app open here. If this stays after a reload, the app update may still be publishing. Try again in a few minutes.',
  },
  baddata: {
    label: 'Data damaged',
    title: 'The published data is damaged',
    detail: 'The dashboard could not read it. Try again after the next Notion sync.',
  },
};
