import { browserTranslator } from '../lib/i18n';
import {
  SyncError,
  loadSyncSettings,
  saveSyncSettings,
  syncChapter,
  syncEverything,
} from '../lib/highlight-sync';
import { applyRemoteState, storedChapters } from '../lib/highlight-store';

export function createHighlightSync(options: {
  db: IDBDatabase;
  chapter: string;
  refresh: () => Promise<void>;
  notify: (message: string) => void;
}) {
  const t = browserTranslator();
  const get = <T extends HTMLElement>(id: string) =>
    document.getElementById(id) as T;
  const status = get<HTMLParagraphElement>('highlight-sync-status');
  const form = get<HTMLFormElement>('highlight-sync-form');
  const token = get<HTMLInputElement>('highlight-sync-token');
  const connect = get<HTMLButtonElement>('highlight-sync-connect');
  const actions = get<HTMLDivElement>('highlight-sync-actions');
  const syncNow = get<HTMLButtonElement>('highlight-sync-now');
  const gistLink = get<HTMLAnchorElement>('highlight-sync-gist');
  const turnOff = get<HTMLButtonElement>('highlight-sync-off');
  let settings = loadSyncSettings();
  let timer = 0;
  let running: Promise<boolean> | undefined;
  let again = false;
  let everythingPending = false;

  function show(message: string, failed = false) {
    status.textContent = message;
    status.classList.toggle('is-error', failed);
  }
  const off = () => show(t('Sync is off. Highlights stay in this browser.'));
  function failure(error: unknown) {
    if (error instanceof SyncError && error.status === 401)
      return t('Sync failed. The GitHub token is invalid or has expired.');
    if (error instanceof SyncError && error.status === 403)
      return t(
        'Sync failed. The token needs the gist scope, or GitHub is rate limiting it.',
      );
    return t('Sync failed. Check your connection and try again.');
  }
  function renderControls() {
    form.hidden = settings !== null;
    actions.hidden = settings === null;
    gistLink.hidden = !settings?.gistUrl;
    if (settings?.gistUrl) gistLink.href = settings.gistUrl;
  }
  async function run(
    keepalive: boolean,
    everything: boolean,
  ): Promise<boolean> {
    let synced = false;
    show(t('Syncing…'));
    syncNow.disabled = true;
    do {
      const whole = everything || everythingPending;
      everythingPending = false;
      again = false;
      try {
        // Page load, focus and edits only move this chapter. Turning sync on and
        // "Sync now" move every chapter, so a new browser adopts the whole book.
        const request = whole ? syncEverything : syncChapter;
        const result = await request({
          settings: settings!,
          backend: {
            apply: (remote, chapter) =>
              applyRemoteState(options.db, remote, chapter),
            chapters: () => storedChapters(options.db),
          },
          chapter: options.chapter,
          keepalive,
        });
        // Turning sync off while a request was in flight stays off.
        if (settings) {
          settings = result.settings;
          saveSyncSettings(settings);
        }
        if (result.pulled) await options.refresh();
        show(t('Synced with a GitHub Gist.'));
        synced = true;
      } catch (error) {
        show(failure(error), true);
      }
    } while (again);
    syncNow.disabled = false;
    return synced;
  }
  function sync(keepalive = false, everything = false): Promise<boolean> {
    if (!settings) return Promise.resolve(false);
    if (running) {
      again = true;
      everythingPending ||= everything;
      return running;
    }
    running = run(keepalive, everything).finally(() => {
      running = undefined;
    });
    return running;
  }
  function schedule() {
    if (!settings) return;
    clearTimeout(timer);
    timer = window.setTimeout(() => void sync(), 2500);
  }
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const value = token.value.trim();
    if (!value || running) return;
    settings = { token: value, gistId: null, gistUrl: null };
    token.value = '';
    connect.disabled = true;
    const synced = await sync(false, true);
    connect.disabled = false;
    if (!synced) {
      settings = null;
      renderControls();
      return;
    }
    if (!saveSyncSettings(settings))
      options.notify(t('Could not save the token in this browser.'));
    renderControls();
  });
  syncNow.addEventListener('click', () => void sync(false, true));
  turnOff.addEventListener('click', () => {
    clearTimeout(timer);
    settings = null;
    saveSyncSettings(null);
    renderControls();
    off();
  });
  // Publish pending edits before the tab goes to the background.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && timer) {
      clearTimeout(timer);
      timer = 0;
      void sync(true);
    }
  });
  renderControls();
  if (!settings) off();
  return { enabled: () => settings !== null, sync, schedule };
}
