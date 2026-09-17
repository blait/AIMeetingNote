/**
 * Recovers audio whose session record was lost.
 *
 * A bug deleted the session row of a recording that was still in progress. The
 * chunk writer does not check whether a session exists, so every chunk that
 * arrived afterwards was still stored — the audio survived, invisible, with only
 * its metadata gone.
 *
 * This rebuilds a session from the orphaned chunks. It is recoverable because the
 * session id embeds the recording's start time (`rec-<epochMs>-<random>`), so the
 * true recording instant is not lost either.
 *
 * Kept as a permanent repair path rather than a one-off script: any future crash
 * between creating a session and writing its metadata leaves the same shape.
 *
 * The database is opened through `recordingStore.openDb` rather than directly.
 * Opening it here with `indexedDB.open(name)` — no version — created the database
 * at version 1 with no object stores whenever recovery ran first, which broke the
 * app outright for anyone whose browser had never stored a recording.
 */
import { CHUNK_STORE, createSession, listSessions, openDb } from './recordingStore';

export interface OrphanGroup {
  sessionId: string;
  bytes: number;
  chunkCount: number;
  /** Recovered from the id, which encodes when recording began. */
  startedAtUtc?: string;
}

/** `rec-1789025529536-ljso2z` → the embedded start instant. */
function startFromId(sessionId: string): string | undefined {
  const match = /^rec-(\d{13})-/.exec(sessionId);
  if (!match) return undefined;
  const ms = Number(match[1]);
  // Sanity-check: a plausible recording, not a random number.
  if (!Number.isFinite(ms) || ms < Date.UTC(2020, 0, 1) || ms > Date.now() + 86_400_000) {
    return undefined;
  }
  return new Date(ms).toISOString();
}

/** Chunk groups with no surviving session row. */
export async function findOrphanedChunks(): Promise<OrphanGroup[]> {
  const db = await openDb();
  if (!db.objectStoreNames.contains(CHUNK_STORE)) return [];

  const known = new Set((await listSessions()).map((s) => s.id));

  const records = await new Promise<Array<{ sessionId: string; blob: Blob }>>((resolve, reject) => {
    const tx = db.transaction(CHUNK_STORE, 'readonly');
    const req = tx.objectStore(CHUNK_STORE).getAll();
    req.onsuccess = () => resolve(req.result as Array<{ sessionId: string; blob: Blob }>);
    req.onerror = () => reject(req.error);
  });

  const groups = new Map<string, { bytes: number; count: number }>();
  for (const r of records) {
    if (!r.sessionId || known.has(r.sessionId)) continue;
    const g = groups.get(r.sessionId) ?? { bytes: 0, count: 0 };
    g.bytes += r.blob.size;
    g.count += 1;
    groups.set(r.sessionId, g);
  }

  return [...groups.entries()]
    .map(([sessionId, g]) => ({
      sessionId,
      bytes: g.bytes,
      chunkCount: g.count,
      startedAtUtc: startFromId(sessionId),
    }))
    .sort((a, b) => (b.startedAtUtc ?? '').localeCompare(a.startedAtUtc ?? ''));
}

/**
 * Rebuilds session rows for orphaned chunks so they appear in the pending list
 * and can be uploaded or downloaded.
 *
 * The mime type cannot be recovered from the chunks, so the browser's usual
 * output is assumed; duration is estimated from the chunk count, since chunks
 * arrive on a fixed timeslice.
 */
export async function recoverOrphanedChunks(
  timesliceSec = 5,
  mimeType = 'audio/webm',
): Promise<number> {
  const orphans = await findOrphanedChunks();
  let recovered = 0;

  for (const orphan of orphans) {
    // Below this there is no meaningful audio to restore.
    if (orphan.bytes < 2048) continue;

    await createSession({
      id: orphan.sessionId,
      startedAtUtc: orphan.startedAtUtc ?? new Date().toISOString(),
      mimeType,
      // Approximate: the exact figure died with the session row.
      durationSec: orphan.chunkCount * timesliceSec,
      state: 'complete',
      lastError: '세션 정보가 유실되어 복구되었습니다. 길이는 추정치입니다.',
      updatedAtMs: Date.now(),
    });
    recovered += 1;
  }

  return recovered;
}
