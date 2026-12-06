import assert from 'node:assert/strict';
import test from 'node:test';
import {
  diffSyncState,
  mergeSynced,
  parseSyncDocument,
  serializeSyncDocument,
} from '../src/lib/annotations.ts';
import {
  SyncError,
  syncChapter,
  syncEverything,
  syncFilename,
} from '../src/lib/highlight-sync.ts';

const chapter = 'ai-agents-in-depth:en:chapter2';
const empty = { highlights: [], deleted: [] };
const record = (id, fields = {}) => ({
  id,
  chapter,
  quote: `quote ${id}`,
  prefix: '',
  suffix: '',
  start: 0,
  end: `quote ${id}`.length,
  createdAt: '2026-01-01T00:00:00.000Z',
  ...fields,
});
const tombstone = (id, deletedAt) => ({ id, chapter, deletedAt });
const ids = (records) => records.map((item) => item.id).sort();

test('sync documents round-trip and reject other chapters or malformed deletions', () => {
  const state = {
    highlights: [
      record('a', { updatedAt: '2026-02-01T00:00:00.000Z', note: 'x' }),
    ],
    deleted: [tombstone('b', '2026-02-02T00:00:00.000Z')],
  };
  const document = serializeSyncDocument(state, chapter);
  assert.equal(document.version, 3);
  assert.equal(document.chapter, chapter);
  assert.deepEqual(parseSyncDocument(document, chapter), state);
  assert.deepEqual(
    parseSyncDocument({ ...document, deleted: undefined }, chapter),
    {
      highlights: state.highlights,
      deleted: [],
    },
  );
  assert.throws(
    () => parseSyncDocument(document, 'ai-agents-in-depth:en:chapter3'),
    /not a highlights sync document/,
  );
  assert.throws(() =>
    parseSyncDocument(
      { ...document, deleted: [{ id: 'b', chapter }] },
      chapter,
    ),
  );
  assert.throws(() =>
    parseSyncDocument(
      { ...document, deleted: [{ ...tombstone('b', 'yesterday') }] },
      chapter,
    ),
  );
  assert.throws(() =>
    parseSyncDocument(
      { ...document, version: 2, deleted: state.deleted },
      chapter,
    ),
  );
});

test('each side adopts what the other added or edited, newest note wins', () => {
  const local = {
    highlights: [
      record('local-only', { updatedAt: '2026-03-01T00:00:00.000Z' }),
      record('shared', {
        note: 'local edit',
        updatedAt: '2026-03-03T00:00:00.000Z',
      }),
      record('remote-wins', {
        note: 'older local edit',
        updatedAt: '2026-03-02T00:00:00.000Z',
      }),
    ],
    deleted: [],
  };
  const remote = {
    highlights: [
      record('remote-only', { updatedAt: '2026-03-01T00:00:00.000Z' }),
      record('shared', {
        note: 'older remote edit',
        updatedAt: '2026-03-02T00:00:00.000Z',
      }),
      record('remote-wins', {
        note: 'remote edit',
        updatedAt: '2026-03-04T00:00:00.000Z',
      }),
    ],
    deleted: [],
  };
  const merged = mergeSynced(local, remote);
  assert.deepEqual(ids(merged.highlights), [
    'local-only',
    'remote-only',
    'remote-wins',
    'shared',
  ]);
  const notes = Object.fromEntries(
    merged.highlights.map((item) => [item.id, item.note]),
  );
  assert.equal(notes.shared, 'local edit');
  assert.equal(notes['remote-wins'], 'remote edit');
  assert.equal(merged.localChanged, true);
  assert.equal(merged.remoteChanged, true);
  assert.deepEqual(mergeSynced(merged, remote).localChanged, false);
  assert.deepEqual(mergeSynced(local, merged).remoteChanged, false);
});

test('deletions propagate to the other device and a later edit can revive a highlight', () => {
  const live = record('gone', { createdAt: '2026-03-01T00:00:00.000Z' });
  const deleted = tombstone('gone', '2026-03-05T00:00:00.000Z');
  const afterDelete = mergeSynced(
    { highlights: [live], deleted: [] },
    {
      ...empty,
      deleted: [deleted],
    },
  );
  assert.deepEqual(afterDelete.deleted, [deleted]);
  assert.deepEqual(afterDelete.highlights, []);
  assert.equal(afterDelete.localChanged, true);
  // The remote already holds the deletion, so nothing needs publishing.
  assert.equal(afterDelete.remoteChanged, false);
  const revived = record('gone', {
    note: 'edited after deletion',
    updatedAt: '2026-03-06T00:00:00.000Z',
  });
  assert.deepEqual(
    mergeSynced(
      { highlights: [revived], deleted: [] },
      {
        ...empty,
        deleted: [deleted],
      },
    ).highlights,
    [revived],
  );
  // Same instant: the deletion wins, and the mirror image agrees.
  const tied = record('tied', { updatedAt: '2026-03-05T00:00:00.000Z' });
  const tiedTomb = tombstone('tied', '2026-03-05T00:00:00.000Z');
  for (const [a, b] of [
    [
      { highlights: [tied], deleted: [] },
      { ...empty, deleted: [tiedTomb] },
    ],
    [
      { ...empty, deleted: [tiedTomb] },
      { highlights: [tied], deleted: [] },
    ],
  ]) {
    const result = mergeSynced(a, b);
    assert.deepEqual(result.highlights, []);
    assert.deepEqual(result.deleted, [tiedTomb]);
  }
  // Undo restores with a fresh id, so the old tombstone leaves it alone.
  const restored = { ...live, id: 'restored' };
  assert.deepEqual(
    mergeSynced(
      { highlights: [restored], deleted: [] },
      { ...empty, deleted: [deleted] },
    ).highlights,
    [restored],
  );
});

test('a newer draft from a device without the note keeps the note saved elsewhere', () => {
  const saved = record('shared', {
    note: 'finished at home',
    updatedAt: '2026-03-02T00:00:00.000Z',
  });
  const staleDraft = record('shared', {
    noteDraft: 'unfinished',
    updatedAt: '2026-03-03T00:00:00.000Z',
  });
  const expected = { ...staleDraft, note: 'finished at home' };
  // Either device can be the one that merges, and the inputs stay untouched.
  for (const [local, remote] of [
    [
      { highlights: [staleDraft], deleted: [] },
      { highlights: [saved], deleted: [] },
    ],
    [
      { highlights: [saved], deleted: [] },
      { highlights: [staleDraft], deleted: [] },
    ],
  ]) {
    const merged = mergeSynced(local, remote);
    assert.deepEqual(merged.highlights, [expected]);
    assert.equal(merged.localChanged, true);
    assert.equal(merged.remoteChanged, true);
    assert.equal(mergeSynced(merged, merged).localChanged, false);
  }
  assert.equal(Object.hasOwn(staleDraft, 'note'), false);
  assert.equal(Object.hasOwn(saved, 'noteDraft'), false);
  // Saving still replaces an older note, including when the newer save empties it.
  const cleared = record('shared', {
    note: '',
    updatedAt: '2026-03-04T00:00:00.000Z',
  });
  assert.deepEqual(
    mergeSynced(
      { highlights: [cleared], deleted: [] },
      { highlights: [expected], deleted: [] },
    ).highlights,
    [cleared],
  );
});

test('legacy records without updatedAt use createdAt and tombstones expire after a year', () => {
  const legacy = record('legacy');
  assert.equal(
    mergeSynced(
      { highlights: [legacy], deleted: [] },
      {
        ...empty,
        deleted: [tombstone('legacy', '2026-01-02T00:00:00.000Z')],
      },
    ).highlights.length,
    0,
  );
  const old = tombstone('old', '2024-01-01T00:00:00.000Z');
  const stale = record('old');
  const merged = mergeSynced(
    { highlights: [stale], deleted: [] },
    {
      ...empty,
      deleted: [old],
    },
    '2026-01-01T00:00:00.000Z',
  );
  assert.deepEqual(merged.highlights, [stale]);
  assert.deepEqual(merged.deleted, []);
});

test('field order and absent optional fields are not changes, but content is', () => {
  const a = record('a', { note: 'n', updatedAt: '2026-03-01T00:00:00.000Z' });
  const reordered = {
    updatedAt: a.updatedAt,
    note: a.note,
    noteDraft: undefined,
    createdAt: a.createdAt,
    end: a.end,
    start: a.start,
    suffix: a.suffix,
    prefix: a.prefix,
    quote: a.quote,
    chapter: a.chapter,
    id: a.id,
  };
  const same = mergeSynced(
    { highlights: [a], deleted: [] },
    { highlights: [reordered], deleted: [] },
  );
  assert.equal(same.localChanged, false);
  assert.equal(same.remoteChanged, false);
  const edited = mergeSynced(
    { highlights: [a], deleted: [] },
    {
      highlights: [
        { ...reordered, note: 'm', updatedAt: '2026-03-02T00:00:00.000Z' },
      ],
      deleted: [],
    },
  );
  assert.equal(edited.localChanged, true);
  assert.equal(edited.remoteChanged, false);
  // Identical timestamps keep the local copy rather than flipping a coin per field.
  const tied = mergeSynced(
    { highlights: [a], deleted: [] },
    {
      highlights: [{ ...reordered, note: 'm' }],
      deleted: [],
    },
  );
  assert.equal(tied.highlights[0].note, 'n');
  assert.equal(tied.localChanged, false);
});

test('diff produces the writes that turn stored records into the merged state', () => {
  const local = {
    highlights: [
      record('keep'),
      record('edit', { note: 'old' }),
      record('gone'),
    ],
    deleted: [tombstone('old-tomb', '2026-03-01T00:00:00.000Z')],
  };
  const merged = {
    highlights: [
      record('keep'),
      record('edit', { note: 'new' }),
      record('back'),
    ],
    deleted: [tombstone('gone', '2026-03-02T00:00:00.000Z')],
  };
  assert.deepEqual(diffSyncState(local, merged), {
    highlights: [merged.highlights[1], merged.highlights[2]],
    tombstones: merged.deleted,
    removeHighlights: ['gone'],
    removeTombstones: ['old-tomb'],
  });
  assert.deepEqual(diffSyncState(local, local), {
    highlights: [],
    tombstones: [],
    removeHighlights: [],
    removeTombstones: [],
  });
});

// In-memory GitHub Gist API covering the calls syncChapter makes.
function github(gists = []) {
  const calls = [];
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  const fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    const method = init.method ?? 'GET';
    calls.push({
      method,
      path: pathname + (url.includes('?') ? `?${url.split('?')[1]}` : ''),
      body: init.body ? JSON.parse(init.body) : undefined,
      auth: init.headers.Authorization,
      keepalive: init.keepalive ?? false,
    });
    if (pathname === '/gists' && method === 'GET') {
      const page = Number(searchParams.get('page'));
      // GitHub listings describe a Gist's files without their contents.
      const listed = (gist) => ({
        ...gist,
        files: Object.fromEntries(
          Object.keys(gist.files).map((name) => [
            name,
            { filename: name, type: 'application/json', size: 0 },
          ]),
        ),
      });
      return json(gists.slice((page - 1) * 100, page * 100).map(listed));
    }
    if (pathname === '/gists' && method === 'POST') {
      const body = JSON.parse(init.body);
      const gist = {
        id: `gist${gists.length + 1}`,
        html_url: `https://gist.github.com/reader/gist${gists.length + 1}`,
        description: body.description,
        files: body.files,
        public: false,
      };
      gists.push(gist);
      return json(gist, 201);
    }
    const match = pathname.match(/^\/gists\/([^/]+)$/);
    if (match) {
      const gist = gists.find((item) => item.id === match[1]);
      if (!gist) return json({ message: 'Not Found' }, 404);
      if (method === 'PATCH')
        Object.assign(gist.files, JSON.parse(init.body).files);
      return json(gist);
    }
    return json({ message: 'Not Found' }, 404);
  };
  return { fetch, gists, calls };
}
// A browser's storage: one state per chapter, as the IndexedDB stores are.
function backend(initial) {
  const states = new Map();
  const stateOf = (key) => {
    if (!states.has(key)) states.set(key, { highlights: [], deleted: [] });
    return states.get(key);
  };
  if (initial) states.set(chapter, initial);
  return {
    states,
    get state() {
      return stateOf(chapter);
    },
    async chapters() {
      return [...states]
        .filter(([, state]) => state.highlights.length || state.deleted.length)
        .map(([key]) => key);
    },
    async apply(remote, key = chapter) {
      states.set(key, mergeSynced(stateOf(key), remote ?? empty));
      return states.get(key);
    },
  };
}
const settings = { token: 'ghp_test', gistId: null, gistUrl: null };

test('first sync finds or creates the Gist, publishes local highlights, then only reads', async () => {
  const api = github();
  const store = backend({ highlights: [record('a')], deleted: [] });
  const result = await syncChapter({
    settings,
    backend: store,
    chapter,
    fetch: api.fetch,
  });
  assert.equal(result.pulled, false);
  assert.equal(result.pushed, true);
  assert.equal(result.settings.gistId, 'gist1');
  assert.match(result.settings.gistUrl, /gist\.github\.com/);
  assert.deepEqual(
    api.calls.map((call) => `${call.method} ${call.path}`),
    ['GET /gists?per_page=100&page=1', 'POST /gists', 'PATCH /gists/gist1'],
  );
  assert.ok(api.calls.every((call) => call.auth === 'Bearer ghp_test'));
  const file = api.gists[0].files[syncFilename(chapter)];
  assert.deepEqual(
    parseSyncDocument(JSON.parse(file.content), chapter).highlights.map(
      (h) => h.id,
    ),
    ['a'],
  );
  assert.ok(api.gists[0].files['README.md']);
  // A second device with nothing new only downloads.
  const other = backend({ highlights: [], deleted: [] });
  const second = await syncChapter({
    settings: result.settings,
    backend: other,
    chapter,
    fetch: api.fetch,
  });
  assert.equal(second.pulled, true);
  assert.equal(second.pushed, false);
  assert.deepEqual(api.calls.at(-1).path, '/gists/gist1');
  // The first device now has nothing to publish either.
  const third = await syncChapter({
    settings: second.settings,
    backend: store,
    chapter,
    fetch: api.fetch,
  });
  assert.equal(third.pushed, false);
});

test('a second device finds the existing Gist beyond the first page and merges both ways', async () => {
  const api = github(
    Array.from({ length: 101 }, (_, index) => ({
      id: `filler${index}`,
      html_url: `https://gist.github.com/reader/filler${index}`,
      description: 'unrelated',
      files: {},
    })),
  );
  const first = await syncChapter({
    settings,
    backend: backend({ highlights: [record('a')], deleted: [] }),
    chapter,
    fetch: api.fetch,
  });
  assert.equal(first.settings.gistId, 'gist102');
  assert.ok(
    api.calls.some((call) => call.path === '/gists?per_page=100&page=2'),
  );
  const second = await syncChapter({
    settings: { ...settings, token: 'ghp_other' },
    backend: backend({ highlights: [record('b')], deleted: [] }),
    chapter,
    fetch: api.fetch,
  });
  assert.equal(second.pulled, true);
  assert.equal(second.pushed, true);
  const stored = parseSyncDocument(
    JSON.parse(api.gists.at(-1).files[syncFilename(chapter)].content),
    chapter,
  );
  assert.deepEqual(ids(stored.highlights), ['a', 'b']);
});

test('a Gist found in the listing is fetched in full, because listings omit file contents', async () => {
  const api = github();
  const first = await syncChapter({
    settings,
    backend: backend({ highlights: [record('a', { note: 'n' })], deleted: [] }),
    chapter,
    fetch: api.fetch,
  });
  // What GitHub's listing really looks like: file metadata, no content.
  const listing = await (
    await api.fetch('https://api.github.com/gists?per_page=100&page=1', {
      headers: { Authorization: 'Bearer ghp_test' },
    })
  ).json();
  assert.equal(listing[0].files[syncFilename(chapter)].content, undefined);
  const before = api.calls.length;
  const other = backend(empty);
  const second = await syncChapter({
    settings: { ...settings, token: 'ghp_other' },
    backend: other,
    chapter,
    fetch: api.fetch,
  });
  assert.equal(second.pulled, true);
  assert.equal(second.pushed, false);
  assert.deepEqual(
    other.state.highlights.map((item) => [item.id, item.note]),
    [['a', 'n']],
  );
  assert.deepEqual(
    api.calls.slice(before).map((call) => `${call.method} ${call.path}`),
    ['GET /gists?per_page=100&page=1', 'GET /gists/gist1'],
  );
  assert.equal(second.settings.gistId, first.settings.gistId);
  assert.equal(api.gists.length, 1);
});

test('a Gist deleted between the listing and the fetch is recreated', async () => {
  const api = github();
  await syncChapter({
    settings,
    backend: backend({ highlights: [record('a')], deleted: [] }),
    chapter,
    fetch: api.fetch,
  });
  const live = api.fetch;
  api.fetch = async (url, init) =>
    url === 'https://api.github.com/gists/gist1'
      ? new Response('{"message":"Not Found"}', { status: 404 })
      : live(url, init);
  const result = await syncChapter({
    settings: { ...settings, token: 'ghp_other' },
    backend: backend({ highlights: [record('b')], deleted: [] }),
    chapter,
    fetch: api.fetch,
  });
  assert.equal(result.settings.gistId, 'gist2');
  assert.deepEqual(
    parseSyncDocument(
      JSON.parse(api.gists[1].files[syncFilename(chapter)].content),
      chapter,
    ).highlights.map((item) => item.id),
    ['b'],
  );
});

const elsewhere = 'ai-agents-in-depth:en:chapter4';
const document = (key, highlights) =>
  JSON.stringify(serializeSyncDocument({ highlights, deleted: [] }, key));

test('turning sync on moves every chapter on either side, not just the open one', async () => {
  const third = 'ai-agents-in-depth:en:chapter3';
  const api = github([
    {
      id: 'shared',
      html_url: 'https://gist.github.com/reader/shared',
      description: 'ai-agent-book highlights sync',
      files: {
        'README.md': { content: 'notes' },
        [syncFilename(elsewhere)]: {
          content: document(elsewhere, [
            record('from-elsewhere', { chapter: elsewhere }),
          ]),
        },
      },
    },
  ]);
  const store = backend({ highlights: [record('here')], deleted: [] });
  store.states.set(third, {
    highlights: [record('there', { chapter: third })],
    deleted: [],
  });
  const result = await syncEverything({
    settings,
    backend: store,
    fetch: api.fetch,
  });
  assert.deepEqual(result.pushedChapters.sort(), [chapter, third]);
  assert.deepEqual(result.pulledChapters, [elsewhere]);
  const contents = Object.fromEntries(
    Object.entries(api.gists[0].files).map(([name, file]) => [
      name,
      file.content,
    ]),
  );
  const idsIn = (key) =>
    parseSyncDocument(
      JSON.parse(contents[syncFilename(key)]),
      key,
    ).highlights.map((item) => item.id);
  assert.deepEqual(idsIn(chapter), ['here']);
  assert.deepEqual(idsIn(third), ['there']);
  assert.deepEqual(idsIn(elsewhere), ['from-elsewhere']);
  assert.deepEqual(
    idsIn('ai-agents-in-depth:en:chapter2'),
    ['here'],
    'the file name maps back to its chapter key',
  );
  assert.deepEqual(
    api.calls.map((call) => `${call.method} ${call.path}`),
    [
      'GET /gists?per_page=100&page=1',
      'GET /gists/shared',
      'PATCH /gists/shared',
      'PATCH /gists/shared',
    ],
  );
  assert.deepEqual(
    store.states.get(elsewhere).highlights.map((item) => item.id),
    ['from-elsewhere'],
  );
});

test('the everyday sync leaves every chapter but the open one alone', async () => {
  const api = github([
    {
      id: 'shared',
      html_url: 'https://gist.github.com/reader/shared',
      description: 'ai-agent-book highlights sync',
      files: {
        'README.md': { content: 'notes' },
        [syncFilename(elsewhere)]: {
          content: document(elsewhere, [
            record('from-elsewhere', { chapter: elsewhere }),
          ]),
        },
      },
    },
  ]);
  const store = backend(empty);
  const result = await syncChapter({
    settings,
    backend: store,
    chapter,
    fetch: api.fetch,
  });
  assert.deepEqual([result.pulled, result.pushed], [false, false]);
  assert.equal(store.states.has(elsewhere), false);
  assert.deepEqual(
    api.calls.map((call) => `${call.method} ${call.path}`),
    ['GET /gists?per_page=100&page=1', 'GET /gists/shared'],
  );
});

test('nothing to move means nothing is published', async () => {
  const api = github();
  const result = await syncEverything({
    settings,
    backend: backend(empty),
    fetch: api.fetch,
  });
  assert.deepEqual([result.pulled, result.pushed], [false, false]);
  assert.deepEqual(Object.keys(api.gists[0].files), ['README.md']);
  assert.equal(api.calls.at(-1).method, 'POST');
});

test('a deleted Gist is recreated instead of failing', async () => {
  const api = github();
  const result = await syncChapter({
    settings: {
      ...settings,
      gistId: 'missing',
      gistUrl: 'https://gist.github.com/reader/missing',
    },
    backend: backend({ highlights: [record('a')], deleted: [] }),
    chapter,
    fetch: api.fetch,
  });
  assert.equal(result.pushed, true);
  assert.equal(result.settings.gistId, 'gist1');
});

test('invalid tokens and unreadable Gist files fail without publishing', async () => {
  const denied = github();
  denied.fetch = async () =>
    new Response('{"message":"Bad credentials"}', { status: 401 });
  await assert.rejects(
    syncChapter({
      settings,
      backend: backend(empty),
      chapter,
      fetch: denied.fetch,
    }),
    (error) => error instanceof SyncError && error.status === 401,
  );
  const api = github([
    {
      id: 'broken',
      html_url: 'https://gist.github.com/reader/broken',
      description: 'ai-agent-book highlights sync',
      files: { [syncFilename(chapter)]: { content: '{"version": 3}' } },
    },
  ]);
  await assert.rejects(
    syncChapter({
      settings: { ...settings, gistId: 'broken', gistUrl: null },
      backend: backend({ highlights: [record('a')], deleted: [] }),
      chapter,
      fetch: api.fetch,
    }),
    /not valid/,
  );
  assert.equal(
    api.calls.some((call) => call.method === 'PATCH'),
    false,
  );
});

test('publishing can outlive the page with keepalive', async () => {
  const api = github();
  await syncChapter({
    settings,
    backend: backend({ highlights: [record('a')], deleted: [] }),
    chapter,
    fetch: api.fetch,
    keepalive: true,
  });
  assert.equal(api.calls.at(-1).keepalive, true);
});

test('a chapter too large for keepalive is published as a normal request', async () => {
  const api = github();
  const bulky = {
    highlights: Array.from({ length: 40 }, (_, index) =>
      record(`big${index}`, { quote: 'x'.repeat(3000), end: 3000 }),
    ),
    deleted: [],
  };
  await syncChapter({
    settings,
    backend: backend(bulky),
    chapter,
    fetch: api.fetch,
    keepalive: true,
  });
  assert.equal(api.calls.at(-1).method, 'PATCH');
  assert.equal(api.calls.at(-1).keepalive, false);
  assert.deepEqual(
    ids(
      parseSyncDocument(
        JSON.parse(api.gists[0].files[syncFilename(chapter)].content),
        chapter,
      ).highlights,
    ),
    ids(bulky.highlights),
  );
});
