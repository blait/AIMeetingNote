/**
 * Passage cutting and result merging for meeting search.
 *
 *   npx esbuild api/test/search.manual.ts --bundle --platform=node --format=cjs \
 *     --outfile=api/test/.search-test.cjs && node api/test/.search-test.cjs
 */
import { CHUNK_CHARS, noteChunks, titleChunk, transcriptChunks } from '../src/search/chunks';
import { excerpt, fuse, groupByMeeting, MIN_SIMILARITY, queryWords } from '../src/search/search';
import type { Hit } from '../src/search/opensearch';
import type { MeetingItem } from '../src/lib/ddb';

let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  console.log(ok ? `PASS  ${name}` : `FAIL  ${name}`, ok ? '' : JSON.stringify(detail));
  if (!ok) failed++;
};
const M = '01KTESTMEET1NG0000000000AA';

// --- note
const note = ['## 요약', '오딘 마이그레이션 일정 논의.', '', '## 액션아이템', ...Array.from({ length: 40 }, (_, i) => `- 항목 ${i} ${'가'.repeat(30)}`)].join('\n');
const nc = noteChunks(M, note);
check('note: passages stay under the size', nc.every((c) => c.text.length <= CHUNK_CHARS + 40), nc.map((c) => c.text.length));
check('note: every passage keeps its section heading', nc.slice(1).every((c) => c.text.startsWith('액션아이템')), nc.map((c) => c.text.slice(0, 8)));
check('note: nothing is lost', nc.map((c) => c.text).join('\n').includes('항목 39') && nc[0]!.text.includes('오딘 마이그레이션'));
check('note: ids are fixed by place', nc.every((c, i) => c.id === `${M}:note:${i}`));
const huge = noteChunks(M, 'x'.repeat(CHUNK_CHARS * 3 + 5));
check('note: a line longer than a passage is cut, not dropped', huge.length === 4 && huge.map((c) => c.text).join('').length === CHUNK_CHARS * 3 + 5);
check('note: an empty note gives nothing', noteChunks(M, '\n\n').length === 0);

// --- transcript
const turns = Array.from({ length: 30 }, (_, i) => ({ speaker: `spk_${i % 3}`, startSec: i * 10.4, text: `발언 ${i} ${'나'.repeat(60)}` }));
const tc = transcriptChunks(M, turns);
check('transcript: passages stay under the size', tc.every((c) => c.text.length <= CHUNK_CHARS), tc.map((c) => c.text.length));
check('transcript: a passage starts where its first turn starts', tc[0]!.startSec === 0 && tc[1]!.startSec === Math.round(turns.findIndex((t) => tc[1]!.text.startsWith(t.text)) * 10.4));
check('transcript: speakers are recorded', tc[0]!.speakers!.sort().join() === 'spk_0,spk_1,spk_2');
check('transcript: every turn lands in exactly one passage', turns.every((t) => tc.filter((c) => c.text.includes(t.text)).length === 1));
check('transcript: blank turns are skipped', transcriptChunks(M, [{ speaker: 'spk_0', startSec: 1, text: '  ' }]).length === 0);
check('title: one passage, none when blank', titleChunk(M, ' 제목 ').length === 1 && titleChunk(M, '  ').length === 0);

// --- merging
const hit = (id: string, meetingId: string, score: number, extra: Partial<Hit> = {}): Hit =>
  ({ id, meetingId, kind: 'note', text: `text ${id}`, score, ...extra }) as Hit;
const word = [hit('a', 'm1', 9, { text: '이었으나 오딘 마이그레이션 일정' }), hit('b', 'm2', 5)];
const meaning = [hit('c', 'm3', 1 + MIN_SIMILARITY + 0.2), hit('a', 'm1', 1.5), hit('d', 'm4', 1 + MIN_SIMILARITY - 0.01)];
const f = fuse(word, meaning);
check('fuse: found by both ranks first', f[0]!.hit.id === 'a' && f[0]!.word && f[0]!.meaning);
check('fuse: a meaning hit below the threshold is dropped', !f.some((x) => x.hit.id === 'd'));
check('fuse: a meaning-only hit above it is kept', f.some((x) => x.hit.id === 'c' && !x.word && x.meaning));

const meetings = new Map<string, MeetingItem>(
  ['m1', 'm2', 'm3'].map((id) => [id, { meetingId: id, title: `회의 ${id}`, startUtc: '2026-12-01T00:00:00Z', teamId: 't', speakerMap: { spk_0: '철수' } } as unknown as MeetingItem]),
);
const g = groupByMeeting(fuse([...word, hit('e', 'm9', 8)], [hit('f', 'm1', 1.6, { kind: 'transcript', startSec: 75, speakers: ['spk_0', 'spk_1'] })]), meetings, 10, '오딘을');
check('group: a meeting the caller cannot read is never returned, whatever the index says', !g.some((x) => x.meetingId === 'm9'));
check('group: one entry per meeting, best first', g.map((x) => x.meetingId).join() === 'm1,m2', g.map((x) => x.meetingId));
check('group: the query word is marked, the copula is not', g[0]!.passages.some((p) => p.text === '이었으나 «오딘» 마이그레이션 일정' && p.match === 'word'), g[0]!.passages);

// --- marking
check('words: a trailing particle is also tried bare', queryWords('오딘을 M8I').join() === '오딘을,M8I,오딘', queryWords('오딘을 M8I'));
check('words: single Korean syllables are not marked, Latin is', queryWords('이 팀 R').join() === 'R');
check('excerpt: case-insensitive, every occurrence', excerpt('m8i 와 M8I', ['M8I']) === '«m8i» 와 «M8I»');
const long = `${'가'.repeat(300)} 오딘 ${'나'.repeat(300)}`;
const ex = excerpt(long, ['오딘']);
check('excerpt: the window is around the first match', ex.startsWith('…') && ex.includes('«오딘»') && ex.endsWith('…') && ex.length < 220, ex.length);
check('excerpt: no match gives the start', excerpt('abc def', ['zzz']) === 'abc def');
check('excerpt: regex characters in the query are literal', excerpt('a.b (c)', ['(c)', '.']) === 'a«.»b «(c)»');
check('group: speakers get their names', g[0]!.passages.some((p) => p.kind === 'transcript' && p.speakers?.join() === '철수,spk_1' && p.match === 'meaning'));

console.log(failed === 0 ? '\nAll search checks passed.' : `\n${failed} check(s) failed.`);
process.exitCode = failed === 0 ? 0 : 1;
