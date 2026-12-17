/**
 * What a meeting becomes in the search index: short passages of its title, note
 * and transcript, each small enough that a hit points at one place.
 *
 * Pure functions, so the cutting can be tested without the index.
 */
import type { DialogueTurn } from '../lib/diarize';

export type ChunkKind = 'title' | 'note' | 'transcript';
export const CHUNK_KINDS: readonly ChunkKind[] = ['title', 'note', 'transcript'];

/** Roughly a paragraph: long enough to carry meaning, short enough to point at one place. */
export const CHUNK_CHARS = 700;

export interface Chunk {
  /** `<meetingId>:<kind>:<n>` — the same place gets the same id, so re-indexing overwrites. */
  id: string;
  meetingId: string;
  kind: ChunkKind;
  n: number;
  text: string;
  /** Transcript passages: where the first turn starts. */
  startSec?: number;
  /** Transcript passages: speaker labels as recorded (`spk_0`), named at read time. */
  speakers?: string[];
}

export const chunkId = (meetingId: string, kind: ChunkKind, n: number) => `${meetingId}:${kind}:${n}`;

/**
 * The note, cut at line ends into passages of about CHUNK_CHARS. A passage keeps
 * the heading it falls under, so a hit on a bare bullet still says which section
 * it came from.
 */
export function noteChunks(meetingId: string, note: string): Chunk[] {
  const out: Chunk[] = [];
  let heading = '';
  let buf: string[] = [];
  const flush = () => {
    const body = buf.join('\n').trim();
    if (body) {
      const text = heading && !body.startsWith(heading) ? `${heading}\n${body}` : body;
      out.push({ id: chunkId(meetingId, 'note', out.length), meetingId, kind: 'note', n: out.length, text });
    }
    buf = [];
  };
  for (const raw of note.split('\n')) {
    const line = raw.trimEnd();
    if (/^#{1,6}\s/.test(line)) {
      flush();
      heading = line.replace(/^#+\s*/, '').trim();
      continue;
    }
    // A single line longer than a passage is cut where it stands.
    for (let s = line; s.length > 0; s = s.slice(CHUNK_CHARS)) {
      const piece = s.slice(0, CHUNK_CHARS);
      if (buf.join('\n').length + piece.length > CHUNK_CHARS) flush();
      buf.push(piece);
    }
    if (!line) buf.push('');
  }
  flush();
  return out;
}

/** Consecutive turns joined into passages of about CHUNK_CHARS; a turn is never split unless it alone is longer. */
export function transcriptChunks(meetingId: string, turns: DialogueTurn[]): Chunk[] {
  const out: Chunk[] = [];
  let text = '';
  let startSec: number | undefined;
  let speakers = new Set<string>();
  const flush = () => {
    if (text.trim()) {
      out.push({
        id: chunkId(meetingId, 'transcript', out.length),
        meetingId,
        kind: 'transcript',
        n: out.length,
        text: text.trim(),
        startSec,
        speakers: [...speakers],
      });
    }
    text = '';
    startSec = undefined;
    speakers = new Set();
  };
  for (const t of turns) {
    const said = t.text.trim();
    if (!said) continue;
    for (let s = said; s.length > 0; s = s.slice(CHUNK_CHARS)) {
      const piece = s.slice(0, CHUNK_CHARS);
      if (text && text.length + piece.length + 1 > CHUNK_CHARS) flush();
      if (startSec === undefined) startSec = Math.max(0, Math.round(t.startSec));
      speakers.add(t.speaker);
      text += (text ? '\n' : '') + piece;
    }
  }
  flush();
  return out;
}

export function titleChunk(meetingId: string, title: string | undefined): Chunk[] {
  const t = (title ?? '').trim();
  return t ? [{ id: chunkId(meetingId, 'title', 0), meetingId, kind: 'title', n: 0, text: t }] : [];
}
