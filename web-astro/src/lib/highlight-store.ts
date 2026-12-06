import {
  chapterKey,
  diffSyncState,
  mergeBackup,
  mergeSynced,
  type Annotation,
  type SyncState,
} from './annotations';

export function openHighlights(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('ai-agent-book-reader', 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('highlights')) {
        const store = db.createObjectStore('highlights', {
          keyPath: 'id',
        });
        store.createIndex('chapter', 'chapter');
      }
      if (!db.objectStoreNames.contains('tombstones')) {
        const store = db.createObjectStore('tombstones', { keyPath: 'id' });
        store.createIndex('chapter', 'chapter');
      }
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () =>
      reject(
        new Error('Close other book tabs and reload to enable highlights.'),
      );
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

export function readHighlights(
  db: IDBDatabase,
  chapter = chapterKey,
): Promise<Annotation[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('highlights', 'readonly');
    const request = tx
      .objectStore('highlights')
      .index('chapter')
      .getAll(chapter);
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

// Report saved only after the whole transaction commits, including batch imports.
export function writeHighlights(
  db: IDBDatabase,
  items: Annotation[],
  remove?: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('highlights', 'readwrite');
    const store = tx.objectStore('highlights');
    for (const item of items)
      store.put({
        ...item,
        updatedAt: item.updatedAt ?? new Date().toISOString(),
      });
    if (remove) store.delete(remove);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

// Read and patch in one transaction so a note edit cannot overwrite unrelated annotation fields.
export function updateNote(
  db: IDBDatabase,
  id: string,
  patch: Pick<Annotation, 'note' | 'noteDraft'>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('highlights', 'readwrite');
    const store = tx.objectStore('highlights');
    const request = store.get(id);
    request.onsuccess = () => {
      if (!request.result) {
        tx.abort();
        return;
      }
      store.put({
        ...request.result,
        ...patch,
        updatedAt: new Date().toISOString(),
      });
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () =>
      reject(tx.error ?? new Error('This highlight no longer exists.'));
    tx.onerror = () => reject(tx.error);
  });
}

export function importHighlights(
  db: IDBDatabase,
  imported: Annotation[],
  chapter = chapterKey,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('highlights', 'readwrite');
    const store = tx.objectStore('highlights');
    const request = store.index('chapter').getAll(chapter);
    request.onsuccess = () => {
      const now = new Date().toISOString();
      for (const record of mergeBackup(request.result, imported, () =>
        crypto.randomUUID(),
      ))
        store.put({ ...record, updatedAt: record.updatedAt ?? now });
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

// Capture the latest note/draft and delete in one transaction, so Undo restores
// what was actually removed even if another tab updated it after the list loaded.
export function removeHighlight(
  db: IDBDatabase,
  id: string,
): Promise<Annotation | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['highlights', 'tombstones'], 'readwrite');
    const store = tx.objectStore('highlights');
    const request = store.get(id);
    request.onsuccess = () => {
      if (!request.result) return;
      store.delete(id);
      // Remember the deletion so a sync never restores this highlight.
      tx.objectStore('tombstones').put({
        id,
        chapter: request.result.chapter,
        deletedAt: new Date().toISOString(),
      });
    };
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

// Merge inside one transaction, so a highlight saved while the remote copy was
// downloading joins the merge instead of being overwritten by it.
export function applyRemoteState(
  db: IDBDatabase,
  remote: SyncState | null,
  chapter = chapterKey,
): Promise<SyncState & { localChanged: boolean; remoteChanged: boolean }> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['highlights', 'tombstones'], 'readwrite');
    const highlights = tx.objectStore('highlights');
    const tombstones = tx.objectStore('tombstones');
    const localHighlights = highlights.index('chapter').getAll(chapter);
    const localTombstones = tombstones.index('chapter').getAll(chapter);
    let result: SyncState & {
      localChanged: boolean;
      remoteChanged: boolean;
    };
    localTombstones.onsuccess = () => {
      const local = {
        highlights: localHighlights.result,
        deleted: localTombstones.result,
      };
      result = mergeSynced(local, remote ?? { highlights: [], deleted: [] });
      const changes = diffSyncState(local, result);
      for (const id of changes.removeHighlights) highlights.delete(id);
      for (const id of changes.removeTombstones) tombstones.delete(id);
      for (const record of changes.highlights) highlights.put(record);
      for (const record of changes.tombstones) tombstones.put(record);
    };
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

// Chapters that hold a highlight or a deletion, read from the index alone.
export function storedChapters(db: IDBDatabase): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['highlights', 'tombstones'], 'readonly');
    const chapters = new Set<string>();
    let pending = 0;
    for (const name of ['highlights', 'tombstones']) {
      pending++;
      const request = tx
        .objectStore(name)
        .index('chapter')
        .openKeyCursor(null, 'nextunique');
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          if (!--pending) resolve([...chapters]);
          return;
        }
        chapters.add(String(cursor.key));
        cursor.continue();
      };
    }
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}
