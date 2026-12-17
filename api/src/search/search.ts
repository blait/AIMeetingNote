/**
 * Meeting search: word search and meaning search over the passages of the
 * meetings a caller may read, merged into one ranked list of meetings.
 *
 * Who may read what is decided here, from the live table, exactly as the list and
 * the graph decide it; the index is only ever asked about those meetings.
 */
import { canRead } from '../lib/access';
import { listMeetingsForTeams, teamsOfMeeting } from '../lib/ddb';
import type { MeetingItem } from '../lib/ddb';
import type { ChunkKind } from './chunks';
import { embed } from './embed';
import { vectorSearch, wordSearch } from './opensearch';
import type { Hit } from './opensearch';

/**
 * A meaning-only hit counts when its cosine similarity reaches this. Below it,
 * nearest neighbours are returned whether or not they are related at all.
 *
 * Measured on this app's 2,141 passages (2026-12): unrelated queries (양자컴퓨터,
 * 야유회, 축구, 배당금) peaked at 0.19–0.24; relevant passages of real queries scored
 * 0.29–0.64, the 「오인 마이그레이션」 speech-recognition slip 0.385. 5 + 4 queries — a
 * starting point to re-measure as meetings accumulate.
 */
export const MIN_SIMILARITY = 0.27;
/** Reciprocal rank fusion constant: the usual 60. */
const RRF_K = 60;
const CANDIDATES = 60;

export interface Passage {
  kind: ChunkKind;
  /** Around the first query word found, with every query word wrapped in «»; otherwise the start of the passage. */
  text: string;
  startSec?: number;
  speakers?: string[];
  /** word: the words are there; meaning: similar in meaning only; both. */
  match: 'word' | 'meaning' | 'both';
}

export interface MeetingHit {
  meetingId: string;
  title: string;
  startUtc: string;
  teams: string[];
  score: number;
  passages: Passage[];
}

export interface SearchResult {
  query: string;
  results: MeetingHit[];
  /** How many readable meetings the search covered. */
  searched: number;
}

interface Fused {
  hit: Hit;
  score: number;
  word: boolean;
  meaning: boolean;
}

/**
 * Merges the two lists by rank (reciprocal rank fusion), so neither engine's
 * score scale dominates. Meaning hits below MIN_SIMILARITY are dropped first.
 */
export function fuse(word: Hit[], meaning: Hit[], minSimilarity = MIN_SIMILARITY): Fused[] {
  const byId = new Map<string, Fused>();
  word.forEach((h, rank) => {
    byId.set(h.id, { hit: h, score: 1 / (RRF_K + rank + 1), word: true, meaning: false });
  });
  meaning
    .filter((h) => h.score - 1 >= minSimilarity)
    .forEach((h, rank) => {
      const f = byId.get(h.id);
      if (f) {
        f.score += 1 / (RRF_K + rank + 1);
        f.meaning = true;
      } else {
        byId.set(h.id, { hit: h, score: 1 / (RRF_K + rank + 1), word: false, meaning: true });
      }
    });
  return [...byId.values()].sort((a, b) => b.score - a.score);
}

const PARTICLE = /(을|를|이|가|은|는|의|에|에서|으로|로|와|과|도|만)$/;

/** The query's words as they may appear in text: as typed, and without a trailing particle. */
export function queryWords(query: string): string[] {
  const words = query.split(/\s+/).map((w) => w.trim()).filter((w) => w.length >= 2 || /[a-z0-9]/i.test(w));
  const out = new Set<string>();
  for (const w of words) {
    out.add(w);
    const bare = w.replace(PARTICLE, '');
    if (bare.length >= 2 && bare !== w) out.add(bare);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A window of the passage around the first query word, every query word in it
 * wrapped in «». Marked here, from the query as typed, rather than by the index:
 * the index matches two-character pieces, and marking those lit up every 「이」.
 */
export function excerpt(text: string, words: string[], max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const re = words.length ? new RegExp(words.map(escapeRe).join('|'), 'gi') : undefined;
  const first = re ? flat.search(re) : -1;
  const start = first < 0 ? 0 : Math.max(0, first - 60);
  let piece = flat.slice(start, start + max);
  if (re) piece = piece.replace(re, (m) => `«${m}»`);
  return `${start > 0 ? '…' : ''}${piece}${start + max < flat.length ? '…' : ''}`;
}

/** Passages grouped by meeting: the best passage decides, more good passages add a little. */
export function groupByMeeting(
  fused: Fused[],
  meetings: Map<string, MeetingItem>,
  limit: number,
  query = '',
  passagesPerMeeting = 3,
): MeetingHit[] {
  const words = queryWords(query);
  const groups = new Map<string, Fused[]>();
  for (const f of fused) {
    if (!meetings.has(f.hit.meetingId)) continue; // never trust the index about readability
    const list = groups.get(f.hit.meetingId) ?? [];
    list.push(f);
    groups.set(f.hit.meetingId, list);
  }
  const out: MeetingHit[] = [];
  for (const [meetingId, list] of groups) {
    const m = meetings.get(meetingId)!;
    const names = m.speakerMap ?? {};
    const score = list.slice(0, 3).reduce((s, f, i) => s + f.score / 2 ** i, 0);
    out.push({
      meetingId,
      title: m.title ?? m.originalFilename ?? '(제목 없음)',
      startUtc: m.startUtc,
      teams: teamsOfMeeting(m),
      score,
      passages: list.slice(0, passagesPerMeeting).map((f) => ({
        kind: f.hit.kind,
        text: excerpt(f.hit.text, words),
        ...(f.hit.startSec !== undefined ? { startSec: f.hit.startSec } : {}),
        ...(f.hit.speakers?.length ? { speakers: f.hit.speakers.map((s) => names[s] ?? s) } : {}),
        match: f.word && f.meaning ? 'both' : f.word ? 'word' : 'meaning',
      })),
    });
  }
  return out.sort((a, b) => b.score - a.score || b.startUtc.localeCompare(a.startUtc)).slice(0, limit);
}

/** The meetings `callerTeams` may read among `queryTeams`' meetings in the window. */
export async function readableMeetings(
  callerTeams: string[],
  queryTeams: string[],
  fromUtc: string,
  toUtc: string,
): Promise<Map<string, MeetingItem>> {
  const all = await listMeetingsForTeams(queryTeams, fromUtc, toUtc);
  return new Map(all.filter((m) => canRead(m, callerTeams)).map((m) => [m.meetingId, m]));
}

export async function searchMeetings(opts: {
  callerTeams: string[];
  queryTeams: string[];
  fromUtc: string;
  toUtc: string;
  query: string;
  limit: number;
}): Promise<SearchResult> {
  const query = opts.query.trim();
  const meetings = await readableMeetings(opts.callerTeams, opts.queryTeams, opts.fromUtc, opts.toUtc);
  const ids = [...meetings.keys()];
  if (!query || ids.length === 0) return { query, results: [], searched: ids.length };
  const [word, meaning] = await Promise.all([
    wordSearch(query, ids, CANDIDATES),
    embed(query).then((v) => vectorSearch(v, ids, CANDIDATES)),
  ]);
  return { query, results: groupByMeeting(fuse(word, meaning), meetings, opts.limit, query), searched: ids.length };
}
