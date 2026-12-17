/**
 * SearchIndexFn: keeps a meeting's passages in the search index in step with the
 * meeting. Invoked asynchronously after a note is written or edited, after a
 * title change, and when a meeting is deleted.
 *
 * The only writer of the index. It reads the meeting's title, note and
 * transcript, embeds each passage and writes it under a fixed id, then deletes
 * whatever that meeting had beyond the new passages.
 */
import { getMeeting, updateMeeting } from '../lib/ddb';
import type { DialogueTurn } from '../lib/diarize';
import { getJson, getText } from '../lib/s3io';
import { CHUNK_KINDS, chunkId, noteChunks, titleChunk, transcriptChunks } from '../search/chunks';
import type { Chunk, ChunkKind } from '../search/chunks';
import { embedAll } from '../search/embed';
import { analyze, chunkIdsOf, countAll, deleteChunks, ensureIndex, INDEX, putChunks } from '../search/opensearch';

export type SearchIndexEvent =
  | { op: 'index'; meetingId: string; parts?: ChunkKind[] }
  /** Diagnostic: how the index's Korean analyzer cuts a text. Reads no documents. */
  | { op: 'analyze'; meetingId?: undefined; text: string }
  /** Diagnostic: passages per index, the retired one included. Reads no text. */
  | { op: 'count'; meetingId?: undefined }
  /** `counts`: what the meeting record said was stored, so passages written too
   *  recently to be found by a search (the index refreshes every ~10 s) still go. */
  | { op: 'drop'; meetingId: string; counts?: Partial<Record<ChunkKind, number>> };

const knownIds = (meetingId: string, counts: Partial<Record<ChunkKind, number>> = {}) =>
  CHUNK_KINDS.flatMap((k) => Array.from({ length: counts[k] ?? 0 }, (_, n) => chunkId(meetingId, k, n)));

async function drop(meetingId: string, extra: string[] = []): Promise<number> {
  const ids = [...new Set([...(await chunkIdsOf(meetingId)), ...extra])];
  if (ids.length) await deleteChunks(ids);
  return ids.length;
}

export const handler = async (
  event: SearchIndexEvent,
): Promise<{ ok: true; passages?: number; dropped?: number; tokens?: Record<'ko' | 'bigram', string[]>; counts?: Record<string, number | string> }> => {
  await ensureIndex();

  if (event.op === 'count') {
    return { ok: true, counts: await countAll(['passages-v1', INDEX]) };
  }

  if (event.op === 'analyze') {
    return { ok: true, tokens: await analyze(event.text) };
  }

  if (event.op === 'drop') {
    const dropped = await drop(event.meetingId, knownIds(event.meetingId, event.counts));
    console.log(`Search passages of ${event.meetingId} dropped: ${dropped}`);
    return { ok: true, dropped };
  }

  const meeting = await getMeeting(event.meetingId);
  // A partial record (no id, no team) is readable by no one: keep nothing for it.
  if (!meeting || !meeting.meetingId || !meeting.teamId) {
    const dropped = await drop(event.meetingId);
    console.log(`Meeting ${event.meetingId} is gone; dropped ${dropped} passages`);
    return { ok: true, dropped };
  }
  // A first index covers everything, whatever part triggered it.
  const parts = meeting.searchIndexedAt ? (event.parts ?? [...CHUNK_KINDS]) : [...CHUNK_KINDS];

  const chunks: Chunk[] = [];
  if (parts.includes('title')) chunks.push(...titleChunk(meeting.meetingId, meeting.title ?? meeting.originalFilename));
  if (parts.includes('note') && meeting.noteKey) {
    chunks.push(...noteChunks(meeting.meetingId, await getText(meeting.noteKey)));
  }
  const turnsKey = meeting.reconciledKey ?? meeting.dialogueKey;
  if (parts.includes('transcript') && turnsKey) {
    chunks.push(...transcriptChunks(meeting.meetingId, (await getJson<{ turns: DialogueTurn[] }>(turnsKey)).turns));
  }

  const indexedAt = new Date().toISOString();
  const vectors = await embedAll(chunks.map((c) => c.text));
  await putChunks(chunks.map((c, i) => ({ ...c, vec: vectors[i]!, indexedAt })));

  // Whatever the meeting had in these parts beyond what was just written is stale:
  // a shorter note, a re-cut transcript.
  const fresh = new Set(chunks.map((c) => c.id));
  const stale = (await chunkIdsOf(meeting.meetingId, parts)).filter((id) => !fresh.has(id));
  if (stale.length) await deleteChunks(stale);

  const counts = { ...(meeting.searchCounts ?? {}) };
  for (const k of parts) counts[k] = chunks.filter((c) => c.kind === k).length;
  const stillThere = await updateMeeting(meeting.meetingId, { searchIndexedAt: indexedAt, searchCounts: counts });
  if (!stillThere) {
    // Deleted while this ran: the delete could not see passages not written yet.
    const dropped = await drop(meeting.meetingId, [...fresh, ...knownIds(meeting.meetingId, counts)]);
    console.log(`Meeting ${meeting.meetingId} was deleted during indexing; dropped ${dropped} passages`);
    return { ok: true, dropped };
  }
  console.log(`Search passages of ${meeting.meetingId}: ${JSON.stringify(counts)} (${parts.join(',')}), ${stale.length} stale removed`);
  return { ok: true, passages: chunks.length };
};
