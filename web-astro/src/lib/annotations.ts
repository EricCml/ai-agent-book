export const chapterKey = 'ai-agents-in-depth:en:chapter1';
export interface Annotation {
  id: string;
  chapter: string;
  quote: string;
  prefix: string;
  suffix: string;
  start: number;
  end: number;
  createdAt: string;
  updatedAt?: string;
  note?: string;
  noteDraft?: string;
}
// A deletion kept in memory so a later sync does not restore the highlight.
export interface Tombstone {
  id: string;
  chapter: string;
  deletedAt: string;
}
export interface SyncState {
  highlights: Annotation[];
  deleted: Tombstone[];
}

export function anchor(
  text: string,
  item: Annotation,
): { start: number; end: number } | null {
  const matches: number[] = [];
  let index = text.indexOf(item.quote);
  while (index !== -1) {
    matches.push(index);
    index = text.indexOf(item.quote, index + 1);
  }
  // Nearby text disambiguates repeated phrases; never silently choose a different occurrence.
  const contextual = matches.filter(
    (start) =>
      text.slice(0, start).endsWith(item.prefix) &&
      text.slice(start + item.quote.length).startsWith(item.suffix),
  );
  const start =
    contextual.length === 1
      ? contextual[0]
      : matches.length === 1
        ? matches[0]
        : undefined;
  return start === undefined ? null : { start, end: start + item.quote.length };
}

const isTimestamp = (value: unknown) =>
  typeof value === 'string' && Number.isFinite(Date.parse(value));

export function parseBackup(
  value: unknown,
  expectedChapter = chapterKey,
): Annotation[] {
  const data = value as {
    format?: unknown;
    version?: unknown;
    highlights?: unknown;
  } | null;
  if (
    !data ||
    data.format !== 'ai-agent-book-highlights' ||
    (data.version !== 1 && data.version !== 2 && data.version !== 3) ||
    !Array.isArray(data.highlights)
  ) {
    throw new Error('Choose a highlights backup exported from this book.');
  }
  return data.highlights.map((item: unknown) => {
    const a = item as Annotation | null;
    if (
      !a ||
      typeof a.id !== 'string' ||
      !a.id.length ||
      a.id.length > 100 ||
      a.chapter !== expectedChapter ||
      typeof a.quote !== 'string' ||
      !a.quote.trim() ||
      a.quote.length > 10000 ||
      typeof a.prefix !== 'string' ||
      a.prefix.length > 64 ||
      typeof a.suffix !== 'string' ||
      a.suffix.length > 64 ||
      !Number.isSafeInteger(a.start) ||
      a.start < 0 ||
      !Number.isSafeInteger(a.end) ||
      a.end - a.start !== a.quote.length ||
      typeof a.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(a.createdAt)) ||
      (a.updatedAt !== undefined && !isTimestamp(a.updatedAt)) ||
      (a.note !== undefined &&
        (typeof a.note !== 'string' || a.note.length > 10000)) ||
      (a.noteDraft !== undefined &&
        (typeof a.noteDraft !== 'string' || a.noteDraft.length > 10000))
    ) {
      throw new Error(
        'This backup contains an invalid highlight or a different chapter. Nothing was imported.',
      );
    }
    return {
      id: a.id,
      chapter: a.chapter,
      quote: a.quote,
      prefix: a.prefix,
      suffix: a.suffix,
      start: a.start,
      end: a.end,
      createdAt: a.createdAt,
      ...(a.updatedAt !== undefined ? { updatedAt: a.updatedAt } : {}),
      ...(a.note !== undefined ? { note: a.note } : {}),
      ...(a.noteDraft !== undefined ? { noteDraft: a.noteDraft } : {}),
    };
  });
}

export function samePassage(a: Annotation, b: Annotation) {
  return (
    a.chapter === b.chapter &&
    a.quote === b.quote &&
    a.prefix === b.prefix &&
    a.suffix === b.suffix
  );
}

// Enrich empty highlights, but keep conflicting notes as separate entries instead of overwriting either.
export function mergeBackup(
  existing: Annotation[],
  imported: Annotation[],
  makeId: () => string,
): Annotation[] {
  const all = [...existing];
  const changes = new Map<string, Annotation>();
  for (const item of imported) {
    const matches = all.filter((record) => samePassage(record, item));
    if (
      matches.some(
        (record) =>
          (record.note ?? '') === (item.note ?? '') &&
          record.noteDraft === item.noteDraft,
      )
    )
      continue;
    if (matches.length && !item.note && item.noteDraft === undefined) continue;
    const empty = matches.find(
      (record) => !record.note && record.noteDraft === undefined,
    );
    const merged = { ...item, id: empty?.id ?? makeId() };
    if (empty) all.splice(all.indexOf(empty), 1, merged);
    else all.push(merged);
    changes.set(merged.id, merged);
  }
  return [...changes.values()];
}

export function parseSyncDocument(
  value: unknown,
  expectedChapter = chapterKey,
): SyncState {
  const data = value as {
    version?: unknown;
    chapter?: unknown;
    deleted?: unknown;
  } | null;
  if (
    !data ||
    data.version !== 3 ||
    data.chapter !== expectedChapter ||
    (data.deleted !== undefined && !Array.isArray(data.deleted))
  ) {
    throw new Error('This is not a highlights sync document for this chapter.');
  }
  const deleted = (data.deleted ?? []).map((item: unknown) => {
    const tombstone = item as Tombstone | null;
    if (
      !tombstone ||
      typeof tombstone.id !== 'string' ||
      !tombstone.id.length ||
      tombstone.id.length > 100 ||
      tombstone.chapter !== expectedChapter ||
      !isTimestamp(tombstone.deletedAt)
    ) {
      throw new Error('This sync document contains an invalid deletion.');
    }
    return {
      id: tombstone.id,
      chapter: tombstone.chapter,
      deletedAt: tombstone.deletedAt,
    };
  });
  return { highlights: parseBackup(value, expectedChapter), deleted };
}

export function serializeSyncDocument(state: SyncState, chapter: string) {
  const byId = (a: { id: string }, b: { id: string }) =>
    a.id.localeCompare(b.id);
  return {
    format: 'ai-agent-book-highlights',
    version: 3,
    chapter,
    highlights: [...state.highlights].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || byId(a, b),
    ),
    deleted: [...state.deleted].sort(
      (a, b) => a.deletedAt.localeCompare(b.deletedAt) || byId(a, b),
    ),
  };
}

// Field order and absent optional fields must not count as a difference between devices.
export function canonicalRecord(record: Annotation | Tombstone) {
  return JSON.stringify(
    'deletedAt' in record
      ? [record.id, record.chapter, record.deletedAt]
      : [
          record.id,
          record.chapter,
          record.quote,
          record.prefix,
          record.suffix,
          record.start,
          record.end,
          record.createdAt,
          record.updatedAt ?? null,
          record.note ?? null,
          record.noteDraft ?? null,
        ],
  );
}

function sameSyncState(a: SyncState, b: SyncState) {
  const signature = ({ highlights, deleted }: SyncState) =>
    JSON.stringify(
      [...highlights, ...deleted]
        .sort((x, y) => x.id.localeCompare(y.id))
        .map(canonicalRecord),
    );
  return signature(a) === signature(b);
}

// The writes that turn the stored local state into the merged one.
export function diffSyncState(local: SyncState, merged: SyncState) {
  const current = new Map<string, { deleted: boolean; signature: string }>();
  for (const record of local.highlights)
    current.set(record.id, {
      deleted: false,
      signature: canonicalRecord(record),
    });
  for (const record of local.deleted)
    current.set(record.id, {
      deleted: true,
      signature: canonicalRecord(record),
    });
  const changes = {
    highlights: [] as Annotation[],
    tombstones: [] as Tombstone[],
    removeHighlights: [] as string[],
    removeTombstones: [] as string[],
  };
  const keep = (record: Annotation | Tombstone, deleted: boolean) => {
    const existing = current.get(record.id);
    // A highlight that became a deletion, or the reverse, leaves its old store.
    if (existing && existing.deleted !== deleted)
      (existing.deleted
        ? changes.removeTombstones
        : changes.removeHighlights
      ).push(record.id);
    if (
      !existing ||
      existing.deleted !== deleted ||
      existing.signature !== canonicalRecord(record)
    ) {
      if (deleted) changes.tombstones.push(record as Tombstone);
      else changes.highlights.push(record as Annotation);
    }
    current.delete(record.id);
  };
  for (const record of merged.highlights) keep(record, false);
  for (const record of merged.deleted) keep(record, true);
  for (const [id, existing] of current)
    (existing.deleted
      ? changes.removeTombstones
      : changes.removeHighlights
    ).push(id);
  return changes;
}

interface RecordVersion {
  at: number;
  deleted: boolean;
  record: Annotation | Tombstone;
}

// Last write wins per highlight, so a note edited on either device replaces the
// older copy while deletions stay deleted, and a saved note is never dropped by
// a newer version that has none. Tombstones expire after a year.
export function mergeSynced(
  local: SyncState,
  remote: SyncState,
  now = new Date().toISOString(),
): SyncState & { localChanged: boolean; remoteChanged: boolean } {
  const versions = new Map<string, RecordVersion>();
  const consider = (version: RecordVersion) => {
    const current = versions.get(version.record.id);
    if (
      !current ||
      version.at > current.at ||
      (version.at === current.at && version.deleted && !current.deleted)
    )
      versions.set(version.record.id, version);
  };
  const expiresBefore = Date.parse(now) - 365 * 24 * 60 * 60 * 1000;
  for (const state of [local, remote]) {
    for (const record of state.highlights)
      consider({
        at: Date.parse(record.updatedAt ?? record.createdAt),
        record,
        deleted: false,
      });
    for (const record of state.deleted)
      if (Date.parse(record.deletedAt) >= expiresBefore)
        consider({ at: Date.parse(record.deletedAt), record, deleted: true });
  }
  const merged: SyncState = { highlights: [], deleted: [] };
  for (const { record, deleted } of versions.values()) {
    if (deleted) merged.deleted.push(record as Tombstone);
    else {
      // Saving a draft also updates a highlight, so the newer version can come
      // from a device that never had the note. Removing a note stores an empty
      // string, so a missing note only means that, and the saved one survives.
      const live = record as Annotation;
      const noted =
        live.note === undefined &&
        [...local.highlights, ...remote.highlights].find(
          (other) => other.id === live.id && other.note !== undefined,
        );
      merged.highlights.push(noted ? { ...live, note: noted.note } : live);
    }
  }
  return {
    ...merged,
    localChanged: !sameSyncState(merged, local),
    remoteChanged: !sameSyncState(merged, remote),
  };
}
