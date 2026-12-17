/**
 * The search index in OpenSearch Serverless: one document per passage of a
 * meeting (see chunks.ts), with Korean word analysis (nori) on the text and a
 * Titan embedding next to it for meaning search.
 *
 * The index holds no permission data. Every read is given the ids of the meetings
 * the caller may read, decided from the live table the same way the list decides
 * it, and filters to those — so a change of team or sharing applies on the next
 * search with nothing in the index to update.
 */
import { signedFetch } from '../lib/sigv4';
import type { Chunk, ChunkKind } from './chunks';
import { EMBED_DIMENSIONS } from './embed';

const ENDPOINT = process.env.SEARCH_ENDPOINT;
/**
 * Versioned, so a mapping change can be built beside the old index and switched to.
 * v1 (nori only) cut 「M8I」 into m/8/i and matched the copula 「이」 in nearly every
 * passage; it was emptied before v2 was filled.
 */
export const INDEX = 'passages-v2';

export class SearchUnavailable extends Error {}

/**
 * Reads give up before the API's 29 s limit, so a slow cold start comes back as a
 * clean error the page can retry, not as a gateway timeout.
 */
const READ_TIMEOUT_MS = 24_000;

async function call<T>(method: string, path: string, body?: unknown, ndjson = false, timeoutMs?: number): Promise<T> {
  if (!ENDPOINT) throw new SearchUnavailable('SEARCH_ENDPOINT is not set');
  const res = await signedFetch('aoss', `${ENDPOINT}${path}`, {
    method,
    timeoutMs,
    headers: body === undefined ? {} : { 'content-type': ndjson ? 'application/x-ndjson' : 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  if (res.status === 404 && method === 'HEAD') return undefined as T;
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`OpenSearch ${method} ${path} failed (${res.status}): ${res.text.slice(0, 400)}`);
  }
  return (res.text ? JSON.parse(res.text) : undefined) as T;
}

const MAPPING = {
  settings: {
    index: { knn: true },
    analysis: {
      analyzer: {
        // Dictionary analysis: stems and drops particles and endings. Good on
        // ordinary Korean, poor on this app's loanwords and instance names
        // (「알파라이」 → 알파/라/이, 「M8I」 → m/8/i), so it is used for phrases only.
        ko: { type: 'custom', tokenizer: 'ko_tokenizer', filter: ['lowercase', 'ko_pos', 'nori_readingform'] },
        // Overlapping two-character pieces of Korean (「마이그레이션을」 → 마이/이그/…/션을),
        // Latin words whole (「M8I」 → m8i). Finds a word inside any inflection or
        // compound, whatever the dictionary knows.
        bigram: { type: 'custom', tokenizer: 'standard', filter: ['cjk_width', 'lowercase', 'cjk_bigram'] },
      },
      tokenizer: { ko_tokenizer: { type: 'nori_tokenizer', decompound_mode: 'mixed' } },
      filter: {
        // The default stop list, plus the copula 이다/아니다 (VCP, VCN): left in, 「이」
        // from 「이었으나」「거죠」「입니다」 matched almost every passage.
        ko_pos: {
          type: 'nori_part_of_speech',
          // Lucene's default list in its fine-grained tags (EP/EF/EC… not E), then VCP, VCN.
          stoptags: [
            'EP', 'EF', 'EC', 'ETN', 'ETM', 'IC', 'JKS', 'JKC', 'JKG', 'JKO', 'JKB', 'JKV', 'JKQ', 'JX', 'JC',
            'MAG', 'MAJ', 'MM', 'SP', 'SSC', 'SSO', 'SC', 'SE', 'XPN', 'XSA', 'XSN', 'XSV', 'UNA', 'NA', 'VSV',
            'VCP', 'VCN',
          ],
        },
      },
    },
  },
  mappings: {
    properties: {
      meetingId: { type: 'keyword' },
      kind: { type: 'keyword' },
      n: { type: 'integer' },
      text: { type: 'text', analyzer: 'ko', fields: { bigram: { type: 'text', analyzer: 'bigram' } } },
      startSec: { type: 'integer' },
      speakers: { type: 'keyword' },
      indexedAt: { type: 'date' },
      // NextGen collections choose the engine themselves and refuse an explicit one.
      vec: { type: 'knn_vector', dimension: EMBED_DIMENSIONS, method: { name: 'hnsw', space_type: 'innerproduct' } },
    },
  },
};

let ensured = false;
/** Creates the index on first use. Two writers racing to create it is harmless. */
export async function ensureIndex(): Promise<void> {
  if (ensured) return;
  try {
    await call('PUT', `/${INDEX}`, MAPPING);
  } catch (err) {
    if (!/resource_already_exists_exception/.test((err as Error).message)) throw err;
  }
  ensured = true;
}

/** The tokens each of the index's analyzers makes of a text. */
export async function analyze(text: string): Promise<Record<'ko' | 'bigram', string[]>> {
  const run = async (analyzer: string) =>
    (await call<{ tokens: Array<{ token: string }> }>('POST', `/${INDEX}/_analyze`, { analyzer, text })).tokens.map((t) => t.token);
  const [ko, bigram] = await Promise.all([run('ko'), run('bigram')]);
  return { ko, bigram };
}

export interface StoredChunk extends Chunk {
  vec: number[];
  indexedAt: string;
}

/** Writes passages under their fixed ids; an existing passage at the same place is replaced. */
export async function putChunks(chunks: StoredChunk[]): Promise<void> {
  for (let i = 0; i < chunks.length; i += 100) {
    const batch = chunks.slice(i, i + 100);
    const body =
      batch
        .map(({ id, ...doc }) => `${JSON.stringify({ index: { _index: INDEX, _id: id } })}\n${JSON.stringify(doc)}`)
        .join('\n') + '\n';
    const res = await call<{ errors: boolean; items: Array<{ index?: { error?: { reason?: string } } }> }>('POST', '/_bulk', body, true);
    if (res.errors) {
      const first = res.items.find((x) => x.index?.error)?.index?.error?.reason;
      throw new Error(`Bulk write had errors: ${first ?? 'unknown'}`);
    }
  }
}

/** Ids of a meeting's stored passages, optionally of some kinds only. */
export async function chunkIdsOf(meetingId: string, kinds?: ChunkKind[]): Promise<string[]> {
  const filter: unknown[] = [{ term: { meetingId } }];
  if (kinds) filter.push({ terms: { kind: kinds } });
  const res = await call<{ hits: { hits: Array<{ _id: string }> } }>('POST', `/${INDEX}/_search`, {
    size: 10_000,
    _source: false,
    query: { bool: { filter } },
  });
  return res.hits.hits.map((h) => h._id);
}

/**
 * Deletes passages by id. (Delete-by-query does not exist on Serverless.) An id
 * that is not there is fine — callers name every id a meeting could have had —
 * any other per-item failure is thrown, so a meeting's text is never left behind
 * silently.
 */
export async function deleteChunks(ids: string[], index = INDEX): Promise<void> {
  for (let i = 0; i < ids.length; i += 500) {
    const body = ids.slice(i, i + 500).map((id) => JSON.stringify({ delete: { _index: index, _id: id } })).join('\n') + '\n';
    const res = await call<{ errors: boolean; items: Array<{ delete?: { status?: number; error?: { reason?: string } } }> }>(
      'POST', '/_bulk', body, true,
    );
    const failed = res.items.filter((x) => x.delete?.error && x.delete.status !== 404);
    if (failed.length) throw new Error(`Bulk delete: ${failed.length} failed, e.g. ${failed[0]!.delete!.error!.reason ?? 'unknown'}`);
  }
}

/** Diagnostic: how many passages each index holds. Reads no text. */
export async function countAll(indexes: string[]): Promise<Record<string, number | string>> {
  const out: Record<string, number | string> = {};
  for (const ix of indexes) {
    try {
      out[ix] = (await call<{ count: number }>('POST', `/${ix}/_count`, { query: { match_all: {} } })).count;
    } catch (err) {
      out[ix] = (err as Error).message.slice(0, 80);
    }
  }
  return out;
}

/**
 * Wakes the search side after it has scaled to zero, so the search the user is
 * about to type does not wait for it. Asks for a meeting id that cannot exist:
 * the answer is always 0 and says nothing.
 */
export async function warm(): Promise<void> {
  await call('POST', `/${INDEX}/_count`, { query: { term: { meetingId: '-' } } }, false, READ_TIMEOUT_MS);
}

export interface Hit {
  id: string;
  meetingId: string;
  kind: ChunkKind;
  text: string;
  startSec?: number;
  speakers?: string[];
  score: number;
}

interface RawHits {
  hits: {
    hits: Array<{
      _id: string;
      _score: number;
      _source: Omit<Hit, 'id' | 'score'>;
    }>;
  };
}

const SOURCE = ['meetingId', 'kind', 'text', 'startSec', 'speakers'];
const toHits = (r: RawHits): Hit[] =>
  r.hits.hits.map((h) => ({ ...h._source, id: h._id, score: h._score }));

/**
 * Word search over the given meetings. A passage matches when it holds most of the
 * query's two-character pieces, or the query as a phrase after dictionary analysis;
 * the exact phrase and titles rank higher.
 */
export async function wordSearch(query: string, meetingIds: string[], size: number): Promise<Hit[]> {
  if (meetingIds.length === 0) return [];
  return toHits(
    await call<RawHits>('POST', `/${INDEX}/_search`, {
      size,
      _source: SOURCE,
      query: {
        bool: {
          filter: [{ terms: { meetingId: meetingIds } }],
          must: [
            {
              bool: {
                should: [
                  { match: { 'text.bigram': { query, minimum_should_match: '60%' } } },
                  { match_phrase: { text: { query, slop: 2 } } },
                ],
                minimum_should_match: 1,
              },
            },
          ],
          should: [
            { match_phrase: { 'text.bigram': { query, slop: 1, boost: 2 } } },
            { term: { kind: { value: 'title', boost: 1.5 } } },
          ],
        },
      },
    }, false, READ_TIMEOUT_MS),
  );
}

/**
 * Meaning search over the given meetings. Scores are 1 + cosine similarity (the
 * vectors are unit length); the caller decides how close is close enough.
 */
export async function vectorSearch(vector: number[], meetingIds: string[], k: number): Promise<Hit[]> {
  if (meetingIds.length === 0) return [];
  return toHits(
    await call<RawHits>('POST', `/${INDEX}/_search`, {
      size: k,
      _source: SOURCE,
      query: { knn: { vec: { vector, k, filter: { terms: { meetingId: meetingIds } } } } },
    }, false, READ_TIMEOUT_MS),
  );
}
