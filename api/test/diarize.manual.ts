/** Verifies the diarizer against real Transcribe output. */
import { readFileSync } from 'node:fs';
import { renderDialogue, speakerLabels, toDialogue, formatOffset } from '../src/lib/diarize';
import type { TranscribeOutput } from '../src/lib/diarize';

const path = process.argv[2] ?? '/tmp/tko.json';
const raw = JSON.parse(readFileSync(path, 'utf8')) as TranscribeOutput;

const turns = toDialogue(raw);
const text = renderDialogue(turns);
const flat = raw.results.transcripts[0]!.transcript;

console.log('turns          :', turns.length);
console.log('speakers       :', speakerLabels(turns).join(', '));
console.log('rendered chars :', text.length, '(flat transcript:', flat.length, ')');
console.log('---\n' + text.slice(0, 400) + '\n---');

// Punctuation must survive: it has no start_time, so naive code drops it.
const punctCount = raw.results.items.filter((i) => i.type === 'punctuation').length;
const renderedPunct = (text.match(/[.,?!]/g) ?? []).length;
console.log('punctuation in source:', punctCount, 'rendered:', renderedPunct);

let fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => {
  console.log(ok ? `PASS  ${n}` : `FAIL  ${n}`, ok ? '' : d ?? '');
  if (!ok) fail++;
};

check('produced turns', turns.length > 0);
check('no unknown speakers', !turns.some((t) => t.speaker === 'spk_unknown'), turns.map(t=>t.speaker));
check('all punctuation preserved', renderedPunct >= punctCount, { punctCount, renderedPunct });
check('no space before punctuation', !/\s[.,?!]/.test(text));
check('word count matches source', text.replace(/\[[^\]]+\]\s*\S+:/g, '').trim().split(/\s+/).length
  >= raw.results.items.filter(i => i.type === 'pronunciation').length * 0.95);
check('offsets ascend', turns.every((t, i) => i === 0 || t.startSec >= turns[i - 1]!.startSec));
check('formatOffset pads', formatOffset(3661) === '1:01:01', formatOffset(3661));
check('formatOffset handles zero', formatOffset(0) === '0:00:00');

// Fallback path: strip inline labels so it must use the segments section.
const stripped: TranscribeOutput = JSON.parse(JSON.stringify(raw));
for (const i of stripped.results.items) delete i.speaker_label;
const viaSegments = toDialogue(stripped);
check('segment-based fallback works',
  viaSegments.length > 0 && !viaSegments.some((t) => t.speaker === 'spk_unknown'),
  viaSegments.slice(0, 3));

// Speaker renaming.
const named = renderDialogue(turns, { spk_0: '박현섭' });
check('speaker rename applies', named.includes('박현섭:') && !named.includes('spk_0:'));

// Empty / malformed input must not throw.
check('empty input is safe', toDialogue({ results: { transcripts: [], items: [] } } as TranscribeOutput).length === 0);

console.log(fail === 0 ? '\nAll diarizer checks passed.' : `\n${fail} failed.`);
process.exit(fail === 0 ? 0 : 1);
