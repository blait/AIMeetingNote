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
/**
 * Bumped from 1 to repair databases that exist but have no object stores.
 *
 * `indexedDB.open(name)` with no version creates the database at version 1 with
 * nothing in it. Recovery used to open that way, so on a browser that had never
 * run the app the empty database won every race: opening at version 1 afterwards
 * matched the existing version, `onupgradeneeded` never fired, and every call
 * failed with "One of the specified object stores was not found" — permanently,
 * since nothing would ever trigger an upgrade. The versionless open is gone, but
 * already-broken browsers need a version change to get an upgrade event at all.
 *
 * The store creation below is guarded by `contains()`, so this is idempotent and
 * loses no existing recordings.
 */
const DB_VERSION = 2;
/** One record per chunk, so a write is small and append-only. */
export const CHUNK_STORE = 'recording-chunks';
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

/**
 * The one place the database is opened.
 *
 * Exported so recovery reuses it: a second opener that passed no version was
 * what created the store-less database this module then could not upgrade.
 */
function open(version: number | undefined): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, version);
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
}

export function openDb(): Promise<IDBDatabase> {
  dbPromise ??= (async () => {
    let db = await open(DB_VERSION);
    if (db.objectStoreNames.contains(SESSION_STORE) && db.objectStoreNames.contains(CHUNK_STORE)) {
      return db;
    }

    // A database at or above our version but missing its stores. Nothing can be
    // stored or read, and no future open would trigger an upgrade to fix it, so
    // the app would stay broken until the user cleared site data by hand.
    // Deleting is safe precisely because there are no stores: there is no
    // recording in here to lose.
    console.warn(`IndexedDB "${DB_NAME}" had no object stores; recreating it`);
    db.close();
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(DB_NAME);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error ?? new Error('IndexedDB delete failed'));
      // Another tab holding the old handle blocks the delete; the reopen below
      // still has to happen, so do not hang waiting for it.
      request.onblocked = () => resolve();
    });

    db = await open(DB_VERSION);
    return db;
  })();
  return dbPromise;
}

function tx<T>(
  storeNames: string | string[],
  mode: IDBTransactionMode,
  run: (tx: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  return openDb().then((db) => {
    const transaction = db.transaction(storeNames, mode);
    const finished = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB write failed'));
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB aborted'));
    });
    // Observed below once `run` settles; this only keeps a failure that arrives
    // first from being reported as unhandled in the meantime.
    finished.catch(() => undefined);

    let work: Promise<T>;
    try {
      work = Promise.resolve(run(transaction));
    } catch (err) {
      work = Promise.reject(err);
    }

    return work.then(
      (value) => finished.then(() => value),
      (err) => {
        // `run` failed part-way. Its rejection used to be dropped, and the
        // transaction committed whatever had already been done: a delete that
        // removed the session row and then failed left the chunks behind, and
        // recovery brought the recording straight back. Roll back, and report
        // the real cause rather than the abort it triggers.
        try {
          transaction.abort();
        } catch {
          // Already committed or aborted; nothing left to roll back.
        }
        const rethrow = () => {
          throw err;
        };
        return finished.then(rethrow, rethrow);
      },
    );
  });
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

/**
 * Removes a session and its chunks. Only call once the upload is confirmed.
 *
 * All or nothing: one transaction, so a failure leaves the recording intact
 * rather than half-deleted. `onProgress` receives the fraction of chunks removed
 * so far, at most once per percent — a long recording is thousands of chunks.
 */
export async function deleteSession(
  sessionId: string,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  await tx([SESSION_STORE, CHUNK_STORE], 'readwrite', async (t) => {
    await asPromise(t.objectStore(SESSION_STORE).delete(sessionId));
    const chunks = t.objectStore(CHUNK_STORE);
    const keys = await asPromise(chunks.index('sessionId').getAllKeys(sessionId));
    let reported = -1;
    for (const [i, key] of keys.entries()) {
      await asPromise(chunks.delete(key));
      const percent = Math.floor(((i + 1) / keys.length) * 100);
      if (percent !== reported) {
        reported = percent;
        onProgress?.((i + 1) / keys.length);
      }
    }
  });
}

/**
 * Marks a recording as taken for as long as one tab is making or uploading it.
 *
 * Every tab of the app shares one IndexedDB, so without this a recording in one
 * tab looked to the others like an abandoned leftover with upload and delete
 * buttons. Deleting it there removed what had been stored so far while the
 * recorder carried on, and the row came back on every load; one tab recorded for
 * eight days that way. Uploading it there, while the recording tab was uploading
 * it too, made a second meeting from the same audio.
 *
 * The recording tab claims it when recording starts and lets go only once its
 * upload has settled. The pending list claims it, if free, for the length of an
 * upload or a delete, so two tabs never act on one recording at once.
 *
 * A Web Lock rather than a heartbeat in the session row: the browser releases it
 * the moment the tab closes, reloads or crashes, and it does not depend on timers
 * that background tabs throttle.
 */
const RECORDING_LOCK_PREFIX = 'meeting-stt:recording:';

export interface RecordingLock {
  /** Settles once other tabs can see the recording as taken (or never will). */
  acquired: Promise<void>;
  /** Lets go; settles once other tabs can see that it is free. */
  release: () => Promise<void>;
}

const noLock = (): RecordingLock => ({ acquired: Promise.resolve(), release: async () => undefined });

/** Takes the claim for a recording that has just been created, so no one else can hold it. */
export function holdRecordingLock(sessionId: string): RecordingLock {
  if (typeof navigator === 'undefined' || !navigator.locks?.request) return noLock();
  let letGo: () => void = () => undefined;
  const untilReleased = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  let released: Promise<unknown> = Promise.resolve();
  const acquired = new Promise<void>((resolve) => {
    released = navigator.locks
      // Granted at once, since the name is unique to this recording, and held
      // until the callback's promise settles.
      .request(RECORDING_LOCK_PREFIX + sessionId, () => {
        resolve();
        return untilReleased;
      })
      // Recording matters more than the marker; carry on without it.
      .catch(() => resolve());
  });
  return {
    acquired,
    release: async () => {
      letGo();
      await released;
    },
  };
}

/**
 * Claims a stored recording if no tab holds it. Resolves to the function that lets
 * go, or to undefined when another tab is recording or uploading it.
 *
 * Without the Web Locks API every recording is free — the behaviour before this.
 */
export function claimIfFree(sessionId: string): Promise<(() => Promise<void>) | undefined> {
  if (typeof navigator === 'undefined' || !navigator.locks?.request) {
    return Promise.resolve(async () => undefined);
  }
  return new Promise((settle) => {
    let letGo: () => void = () => undefined;
    const untilReleased = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const released = navigator.locks
      .request(RECORDING_LOCK_PREFIX + sessionId, { ifAvailable: true }, (lock) => {
        if (!lock) {
          settle(undefined);
          return undefined;
        }
        settle(async () => {
          letGo();
          await released;
        });
        return untilReleased;
      })
      .catch(() => settle(async () => undefined));
  });
}

/**
 * Ids of the recordings some tab of this browser is making or uploading right now.
 *
 * Empty where the Web Locks API is missing, which leaves every stored recording
 * treated as finished — the behaviour before this existed.
 */
export async function liveRecordingIds(): Promise<Set<string>> {
  if (typeof navigator === 'undefined' || !navigator.locks?.query) return new Set();
  try {
    const { held = [] } = await navigator.locks.query();
    return new Set(
      held
        .map((lock) => lock.name ?? '')
        .filter((name) => name.startsWith(RECORDING_LOCK_PREFIX))
        .map((name) => name.slice(RECORDING_LOCK_PREFIX.length)),
    );
  } catch {
    return new Set();
  }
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
