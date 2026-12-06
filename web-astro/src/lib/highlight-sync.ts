import {
  parseSyncDocument,
  serializeSyncDocument,
  type SyncState,
} from './annotations.ts';

export class SyncError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.name = 'SyncError';
    this.status = status;
  }
}

export interface SyncSettings {
  token: string;
  gistId: string | null;
  gistUrl: string | null;
}

type Fetch = typeof fetch;
export interface GistClient {
  token: string;
  fetch?: Fetch;
}
interface GistFile {
  content?: string;
  truncated?: boolean;
}
interface Gist {
  id: string;
  html_url: string;
  description: string | null;
  files: Record<string, GistFile>;
}

const api = 'https://api.github.com';
const gistDescription = 'ai-agent-book highlights sync';
const storageKey = 'book-highlights-sync';
const keepaliveLimit = 60 * 1024;

export const syncFilename = (chapter: string) =>
  `${chapter.replaceAll(':', '.')}.json`;

export function loadSyncSettings(): SyncSettings | null {
  try {
    const saved = JSON.parse(
      localStorage.getItem(storageKey) ?? 'null',
    ) as Partial<SyncSettings> | null;
    const gistId = saved?.gistId ?? null;
    if (
      !saved ||
      typeof saved.token !== 'string' ||
      !saved.token ||
      (gistId !== null && typeof gistId !== 'string')
    )
      return null;
    return {
      token: saved.token,
      gistId,
      gistUrl: typeof saved.gistUrl === 'string' ? saved.gistUrl : null,
    };
  } catch {
    return null;
  }
}

export function saveSyncSettings(settings: SyncSettings | null): boolean {
  try {
    if (settings) localStorage.setItem(storageKey, JSON.stringify(settings));
    else localStorage.removeItem(storageKey);
    return true;
  } catch {
    return false;
  }
}

async function request<T>(
  client: GistClient,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  let response: Response;
  try {
    response = await (client.fetch ?? fetch)(`${api}${path}`, {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${client.token}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...init.headers,
      },
    });
  } catch {
    throw new SyncError('GitHub could not be reached.');
  }
  if (!response.ok)
    throw new SyncError(
      `GitHub responded ${response.status}.`,
      response.status,
    );
  try {
    return (await response.json()) as T;
  } catch {
    throw new SyncError('GitHub returned an unexpected response.');
  }
}

export async function findSyncGist(client: GistClient): Promise<Gist | null> {
  for (let page = 1; page <= 5; page++) {
    const gists = await request<Gist[]>(
      client,
      `/gists?per_page=100&page=${page}`,
    );
    const found = gists.find((gist) => gist.description === gistDescription);
    if (found) return found;
    if (gists.length < 100) return null;
  }
  return null;
}

export function createSyncGist(client: GistClient): Promise<Gist> {
  return request<Gist>(client, '/gists', {
    method: 'POST',
    body: JSON.stringify({
      description: gistDescription,
      public: false,
      files: {
        'README.md': {
          content:
            'Reading highlights and notes for AI Agents in Depth. One JSON file per edition and chapter, written by the book site. Avoid editing files by hand.',
        },
      },
    }),
  });
}

// A Gist deleted behind our back is recreated later rather than treated as a failure.
async function fetchGist(
  client: GistClient,
  gistId: string,
): Promise<Gist | null> {
  try {
    return await request<Gist>(client, `/gists/${encodeURIComponent(gistId)}`);
  } catch (error) {
    if (!(error instanceof SyncError) || error.status !== 404) throw error;
    return null;
  }
}

async function loadGist(
  client: GistClient,
  gistId: string | null,
): Promise<Gist> {
  const known = gistId ? await fetchGist(client, gistId) : null;
  if (known) return known;
  // Listings describe a Gist's files without their contents, so a Gist found
  // by description is only trusted once it has been fetched in full.
  const found = await findSyncGist(client);
  const complete = found && (await fetchGist(client, found.id));
  return complete ?? createSyncGist(client);
}

function documentFrom(gist: Gist, chapter: string): SyncState | null {
  const file = gist.files?.[syncFilename(chapter)];
  if (!file) return null;
  if (file.truncated)
    throw new SyncError('The Gist file for this chapter is too large.');
  try {
    return parseSyncDocument(JSON.parse(file.content ?? ''), chapter);
  } catch {
    throw new SyncError('The Gist file for this chapter is not valid.');
  }
}

export interface SyncBackend {
  // Merges the remote copy of one chapter into this browser.
  apply(
    remote: SyncState | null,
    chapter: string,
  ): Promise<SyncState & { localChanged: boolean; remoteChanged: boolean }>;
  // Chapters that hold anything in this browser.
  chapters(): Promise<string[]>;
}

export interface SyncResult {
  settings: SyncSettings;
  pulled: boolean;
  pushed: boolean;
  // Which chapters each side had to adopt.
  pulledChapters: string[];
  pushedChapters: string[];
}

// Chapter keys contain no dots, so the file name maps back to the chapter.
const chapterFromFilename = (name: string) =>
  name.endsWith('.json')
    ? name.slice(0, -'.json'.length).replaceAll('.', ':')
    : null;

// Pull, merge, push: every sync first adopts remote changes so two devices that
// edited offline keep both, then publishes whatever the remote copy lacks.
async function sync(
  options: {
    settings: SyncSettings;
    backend: SyncBackend;
    fetch?: Fetch;
    keepalive?: boolean;
  },
  chapters: (gist: Gist) => string[],
): Promise<SyncResult> {
  const client = { token: options.settings.token, fetch: options.fetch };
  const gist = await loadGist(client, options.settings.gistId);
  const pulledChapters: string[] = [];
  const pushedChapters: string[] = [];
  for (const chapter of new Set(chapters(gist))) {
    const merged = await options.backend.apply(
      documentFrom(gist, chapter),
      chapter,
    );
    if (merged.localChanged) pulledChapters.push(chapter);
    if (merged.remoteChanged) {
      const content = JSON.stringify(serializeSyncDocument(merged, chapter));
      await request<Gist>(client, `/gists/${encodeURIComponent(gist.id)}`, {
        method: 'PATCH',
        // Browsers drop keepalive bodies over 64 KiB, so a large chapter goes as a normal request.
        keepalive:
          options.keepalive &&
          new TextEncoder().encode(content).length < keepaliveLimit,
        body: JSON.stringify({
          files: { [syncFilename(chapter)]: { content } },
        }),
      });
      pushedChapters.push(chapter);
    }
  }
  return {
    settings: {
      token: options.settings.token,
      gistId: gist.id,
      gistUrl: gist.html_url,
    },
    pulled: pulledChapters.length > 0,
    pushed: pushedChapters.length > 0,
    pulledChapters,
    pushedChapters,
  };
}

interface SyncOptions {
  settings: SyncSettings;
  backend: SyncBackend;
  fetch?: Fetch;
  keepalive?: boolean;
}

// One chapter: what page load, focus and edits use.
export function syncChapter(
  options: SyncOptions & { chapter: string },
): Promise<SyncResult> {
  return sync(options, () => [options.chapter]);
}

// Every chapter on either side: what turning sync on and "Sync now" use, so a
// browser adopts the whole book in one go instead of chapter by chapter.
export async function syncEverything(
  options: SyncOptions,
): Promise<SyncResult> {
  const local = await options.backend.chapters();
  return sync(options, (gist) => [
    ...local,
    ...Object.keys(gist.files ?? {}).flatMap(
      (name) => chapterFromFilename(name) ?? [],
    ),
  ]);
}
