/**
 * Cohere's words given Transcribe's speakers (lib/words.ts), and the sides parser.
 *
 *   npx esbuild api/test/words.manual.ts --bundle --platform=node --format=cjs \
 *     --outfile=api/test/.words-test.cjs && node api/test/.words-test.cjs
 */
import { mergeWords, speakerAt, transcribeSpans, transcribeTurns } from '../src/lib/words';
import type { TimedWord } from '../src/lib/words';
import { parseSides, parseReconciled, buildCohereReconcilePrompt, TRANSCRIPT_OPEN } from '../src/lib/prompt';
import type { TranscribeOutput } from '../src/lib/diarize';

let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  console.log(ok ? `PASS  ${name}` : `FAIL  ${name}`, ok ? '' : JSON.stringify(detail));
  if (!ok) failed++;
};
const w = (text: string, startSec: number, endSec: number): TimedWord => ({ text, startSec, endSec });

const raw = {
  results: {
    transcripts: [{ transcript: '' }],
    items: [],
    speaker_labels: {
      speakers: 2,
      segments: [
        { speaker_label: 'spk_0', start_time: '0.0', end_time: '4.0' },
        { speaker_label: 'spk_1', start_time: '5.0', end_time: '9.0' },
        // Crosstalk: spk_0 cuts in while spk_1 is still talking.
        { speaker_label: 'spk_0', start_time: '8.0', end_time: '12.0' },
      ],
    },
  },
} as unknown as TranscribeOutput;
const spans = transcribeSpans(raw);

check('spans come from the diarization segments, in order', spans.length === 3 && spans[0]!.speaker === 'spk_0' && spans[2]!.startSec === 8);
check('a time inside a span gets its speaker', speakerAt(spans, 2) === 'spk_0' && speakerAt(spans, 6) === 'spk_1');
check('in a gap, the nearer span wins', speakerAt(spans, 4.2) === 'spk_0' && speakerAt(spans, 4.8) === 'spk_1');
check('in crosstalk, the speaker who started last wins', speakerAt(spans, 8.5) === 'spk_0');
check('before the first and after the last span', speakerAt(spans, -1) === 'spk_0' && speakerAt(spans, 99) === 'spk_0');
check('no spans, no speaker', speakerAt([], 3) === undefined);

const turns = mergeWords(
  [w('안녕하세요', 0.5, 1.2), w('오늘', 1.3, 1.6), w('네', 5.2, 5.5), w('맞습니다', 5.6, 6.2), w('그리고', 6.3, 6.6), w('다음', 10.0, 10.4)],
  spans,
);
check('words become turns at each change of speaker',
  turns.length === 3 && turns.map((t) => t.speaker).join() === 'spk_0,spk_1,spk_0', turns);
check('a turn starts at its first word and joins words with spaces',
  turns[1]!.startSec === 5.2 && turns[1]!.text === '네 맞습니다 그리고', turns[1]);

const paused = mergeWords([w('하나', 0.2, 0.5), w('둘', 3.5, 3.8)], spans);
check('a long pause starts a new turn for the same speaker', paused.length === 2 && paused.every((t) => t.speaker === 'spk_0'), paused);

// One speaker for two and a half minutes, a sentence every 10 s: a new turn after 30 s at a sentence end.
const monologue = mergeWords(Array.from({ length: 30 }, (_, i) => w(i % 2 ? '말했습니다.' : '그래서', i * 5, i * 5 + 1)), [{ speaker: 'spk_0', startSec: 0, endSec: 200 }]);
check('a long monologue gets a time at least every half minute or so', monologue.length >= 4 && monologue.every((t, i, a) => i === 0 || t.startSec - a[i - 1]!.startSec <= 60), monologue.map((t) => t.startSec));
const noStop = mergeWords(Array.from({ length: 40 }, (_, i) => w('그리고', i * 2, i * 2 + 1)), [{ speaker: 'spk_0', startSec: 0, endSec: 200 }]);
check('without any sentence end, a turn still ends by a minute', noStop.length >= 2 && noStop.every((t, i, a) => i === 0 || t.startSec - a[i - 1]!.startSec <= 62), noStop.map((t) => t.startSec));

const noLabels = mergeWords([w('혼자', 1, 2)], transcribeSpans({ results: { transcripts: [], items: [] } } as unknown as TranscribeOutput));
check('with no diarization at all, everything is spk_0', noLabels.length === 1 && noLabels[0]!.speaker === 'spk_0');

const fromItems = transcribeSpans({
  results: {
    transcripts: [],
    items: [
      { type: 'pronunciation', start_time: '0.1', end_time: '0.4', speaker_label: 'spk_1', alternatives: [{ content: '예' }] },
      { type: 'punctuation', alternatives: [{ content: '.' }] },
    ],
  },
} as unknown as TranscribeOutput);
check('without segments, spans come from the labelled words', fromItems.length === 1 && fromItems[0]!.speaker === 'spk_1');

const tt = transcribeTurns({
  results: {
    transcripts: [],
    items: [
      { type: 'pronunciation', start_time: '0.1', end_time: '0.4', speaker_label: 'spk_0', alternatives: [{ content: '질문' }] },
      { type: 'punctuation', alternatives: [{ content: '?' }] },
      { type: 'pronunciation', start_time: '0.9', end_time: '1.2', speaker_label: 'spk_1', alternatives: [{ content: '네' }] },
      ...Array.from({ length: 40 }, (_, i) => ({ type: 'pronunciation', start_time: String(2 + i * 2), end_time: String(3 + i * 2), speaker_label: 'spk_1', alternatives: [{ content: '계속' }] })),
    ],
  },
} as unknown as TranscribeOutput);
check('Transcribe words become turns: punctuation joins its word, speakers change turns', tt[0]!.text === '질문?' && tt[1]!.speaker === 'spk_1', tt.slice(0, 2));
check('and a long Transcribe turn is cut by the minute, like the Cohere turns', tt.length >= 3 && tt.every((t, i, a) => i === 0 || t.startSec - a[i - 1]!.startSec <= 62), tt.map((t) => t.startSec));

// --- sides
const sides = parseSides('생각해 보면…\n{"spk_0": {"side": "aws", "why": "AWS 승인을 맡음"}, "spk_1": {"side": "customer"}, "spk_2": {"side": "vendor"}}', ['spk_0', 'spk_1', 'spk_2', 'spk_3']);
check('sides are read out of the reply, around any text', sides.spk_0 === 'aws' && sides.spk_1 === 'customer');
check('an answer that is not a side, or no answer, is unknown', sides.spk_2 === 'unknown' && sides.spk_3 === 'unknown');
check('an unparseable reply leaves every speaker unknown', parseSides('죄송합니다', ['spk_0']).spk_0 === 'unknown');

// --- the reconcile prompt keeps the output contract the parser reads
const prompt = buildCohereReconcilePrompt('[0:00:01] spk_0: 안녕하세요', '[0:00:01] spk_0: 안녕하세요', { speakerLabels: ['spk_0', 'spk_1'] });
check('the prompt names only the existing speakers and the output markers', prompt.includes('spk_0, spk_1만') && prompt.includes(TRANSCRIPT_OPEN));
const parsed = parseReconciled(`${TRANSCRIPT_OPEN}\n[0:00:01] spk_0: 질문입니다\n[0:00:04] spk_1: 네 맞습니다\n<<<END>>>`);
check('a reviewed transcript parses back into turns', parsed?.length === 2 && parsed[1]!.speaker === 'spk_1' && parsed[1]!.startSec === 4, parsed);

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
