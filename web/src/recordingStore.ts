/**
 * Durable storage for in-progress and not-yet-uploaded recordings.
 *
 * Recording chunks used to live only in a JavaScript array, which meant a
 * reload, a crash, or a dropped connection destroyed the audio outright — the
 * meeting was simply gone. Each MediaRecorder timeslice is now written to
 * IndexedDB as it arrives, so the recording survives anything short of clearing
 * site data, and is deleted only once the upload is confirmed.
 *
 * IndexedDB rather than localStorage because it stores Blobs directly and has no
 * ~5 MB ceiling; an hour of Opus audio is roughly 15 MB.
 */

const DB_NAME = 'meeting-stt';
const DB_VERSION = 1;
/** One record per chunk, so a write is small and append-only. */
const CHUNK_STORE = 'recording-chunks';
/** One record per recording session, holding its metadata. */
const SESSION_STORE = 'recording-sessions';

export interface RecordingSession {
  id: string;
  /** When recording began — the meeting's true start time. */
  startedAtUtc: string;
  mimeType: string;
  /** Seconds captured, excluding paused stretches. Updated as it runs. */
  durationSec: number;
  /** `recording` while live, `complete` once stopped and awaiting upload. */
  state: 'recording' | 'complete';
  /** Set when an upload attempt failed, so the UI can explain the wait. */
  lastError?: string;
  updatedAtMs: number;
}

let dbPromise: Promise<IDBDatabase> | undefined;

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SESSION_STORE)) {
        db.createObjectStore(SESSION_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(CHUNK_STORE)) {
        // Auto-incrementing keys preserve arrival order, which is what makes the
        // reassembled Blob playable.
        const store = db.createObjectStore(CHUNK_STORE, { autoIncrement: true });
        store.createIndex('sessionId', 'sessionId', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
  });
  return dbPromise;
}

function tx<T>(
  storeNames: string | string[],
  mode: IDBTransactionMode,
  run: (tx: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(storeNames, mode);
        let result: T;
        transaction.oncomplete = () => resolve(result);
        transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB write failed'));
        transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB aborted'));
        void Promise.resolve(run(transaction)).then((value) => {
          result = value;
        });
      }),
  );
}

const asPromise = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

/** True when the browser can store recordings durably. */
export function isPersistenceSupported(): boolean {
  return typeof indexedDB !== 'undefined';
}

export async function createSession(session: RecordingSession): Promise<void> {
  await tx(SESSION_STORE, 'readwrite', (t) =>
    asPromise(t.objectStore(SESSION_STORE).put(session)),
  );
}

/**
 * Appends one chunk. Called on every timeslice, so it stays a single small write
 * rather than rewriting the whole recording.
 */
export async function appendChunk(sessionId: string, blob: Blob): Promise<void> {
  await tx(CHUNK_STORE, 'readwrite', (t) =>
    asPromise(t.objectStore(CHUNK_STORE).add({ sessionId, blob })),
  );
}

export async function updateSession(
  id: string,
  patch: Partial<RecordingSession>,
): Promise<void> {
  await tx(SESSION_STORE, 'readwrite', async (t) => {
    const store = t.objectStore(SESSION_STORE);
    const existing = await asPromise(store.get(id));
    if (!existing) return;
    await asPromise(store.put({ ...existing, ...patch, updatedAtMs: Date.now() }));
  });
}

export async function listSessions(): Promise<RecordingSession[]> {
  const sessions = await tx(SESSION_STORE, 'readonly', (t) =>
    asPromise(t.objectStore(SESSION_STORE).getAll()),
  );
  return (sessions as RecordingSession[]).sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

export async function getSession(id: string): Promise<RecordingSession | undefined> {
  return tx(SESSION_STORE, 'readonly', (t) =>
    asPromise(t.objectStore(SESSION_STORE).get(id)),
  ) as Promise<RecordingSession | undefined>;
}

/** Reassembles the recording from its stored chunks, in arrival order. */
export async function assembleBlob(session: RecordingSession): Promise<Blob> {
  const records = await tx(CHUNK_STORE, 'readonly', (t) =>
    asPromise(t.objectStore(CHUNK_STORE).index('sessionId').getAll(session.id)),
  );
  const blobs = (records as Array<{ blob: Blob }>).map((r) => r.blob);
  return new Blob(blobs, { type: session.mimeType });
}

/** Total bytes held for a session, for showing the user what is at stake. */
export async function sessionSize(sessionId: string): Promise<number> {
  const records = await tx(CHUNK_STORE, 'readonly', (t) =>
    asPromise(t.objectStore(CHUNK_STORE).index('sessionId').getAll(sessionId)),
  );
  return (records as Array<{ blob: Blob }>).reduce((sum, r) => sum + r.blob.size, 0);
}

/** Removes a session and its chunks. Only call once the upload is confirmed. */
export async function deleteSession(sessionId: string): Promise<void> {
  await tx([SESSION_STORE, CHUNK_STORE], 'readwrite', async (t) => {
    await asPromise(t.objectStore(SESSION_STORE).delete(sessionId));
    const index = t.objectStore(CHUNK_STORE).index('sessionId');
    const keys = await asPromise(index.getAllKeys(sessionId));
    for (const key of keys) {
      await asPromise(t.objectStore(CHUNK_STORE).delete(key));
    }
  });
}

/**
 * Asks the browser not to evict this origin's storage under pressure.
 *
 * Best-effort: some browsers grant it silently, others prompt, others refuse.
 * A refusal is not fatal, it just means eviction is possible on a full disk.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  if (!navigator.storage?.persist) return false;
  try {
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
