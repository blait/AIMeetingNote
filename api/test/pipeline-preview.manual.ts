/**
 * What the Cohere pipeline makes of a real meeting, without touching it: Cohere's
 * words (from gpu/cohere_run.py) given Transcribe's speakers, the model's review of
 * words and speakers, and the AWS/customer sides — written to a local folder only.
 * Reads the meeting record and Transcribe's output; writes nothing back.
 *
 *   npx esbuild api/test/pipeline-preview.manual.ts --bundle --platform=node --format=cjs \
 *     --outfile=api/test/.preview.cjs
 *   TABLE_NAME=… DATA_BUCKET=… node api/test/.preview.cjs <meetingId> <cohere-words.json> <outDir>
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { getMeeting } from '../src/lib/ddb';
import { getJson } from '../src/lib/s3io';
import type { DialogueTurn, TranscribeOutput } from '../src/lib/diarize';
import { formatOffset } from '../src/lib/diarize';
import { mergeWords, spansFromTurns, transcribeSpans, transcribeTurns } from '../src/lib/words';
import type { WordsDoc } from '../src/lib/words';
import { buildCohereReconcilePrompt } from '../src/lib/prompt';
import { classifySides, reconcileInWindows, timeSlices } from '../src/handlers/summarize';

async function main() {
  const [meetingId, wordsFile, outDir] = process.argv.slice(2);
  if (!meetingId || !wordsFile || !outDir) throw new Error('usage: <meetingId> <cohere-words.json> <outDir>');
  const meeting = await getMeeting(meetingId);
  if (!meeting?.dialogueKey) throw new Error('meeting has no Transcribe output');
  const doc = JSON.parse(readFileSync(wordsFile, 'utf8')) as WordsDoc;
  const { turns } = await getJson<{ turns: DialogueTurn[] }>(meeting.dialogueKey);
  // As the summarizer does: Transcribe's raw segments, or its turns once the raw output has expired.
  const raw = meeting.rawTranscriptKey ? await getJson<TranscribeOutput>(meeting.rawTranscriptKey).catch(() => undefined) : undefined;
  console.log(raw ? 'speakers from Transcribe segments' : 'raw output gone; speakers from Transcribe turns');
  const merged = mergeWords(doc.words, raw ? transcribeSpans(raw) : spansFromTurns(turns));
  const labels = [...new Set(merged.map((t) => t.speaker))];
  const ctx = { title: meeting.titleOverride, attendees: meeting.attendees, startUtc: meeting.startUtc, durationSec: meeting.durationSec, speakers: labels };
  const started = Date.now();
  const reviewed = (await reconcileInWindows(
    merged,
    (windows) => timeSlices(windows, raw ? transcribeTurns(raw) : turns, true),
    (window, slice) => buildCohereReconcilePrompt(window, slice, { ...ctx, speakerLabels: labels }),
  )) ?? merged;
  const sides = await classifySides(reviewed, meeting.speakerMap ?? {}, { ...ctx, teams: meeting.teams ?? [] });
  const secs = Math.round((Date.now() - started) / 1000);

  mkdirSync(outDir, { recursive: true });
  const lines = (ts: DialogueTurn[]) => ts.map((t) => `[${formatOffset(t.startSec)}] ${t.speaker}${sides?.[t.speaker] ? `(${sides[t.speaker]})` : ''}: ${t.text}`).join('\n');
  writeFileSync(`${outDir}/preview.json`, JSON.stringify({ merged, reviewed, sides, labels, seconds: secs }, null, 1));
  writeFileSync(`${outDir}/preview-merged.txt`, lines(merged));
  writeFileSync(`${outDir}/preview-reviewed.txt`, lines(reviewed));
  const changed = reviewed.length - merged.length;
  console.log(JSON.stringify({ meetingId, words: doc.words.length, mergedTurns: merged.length, reviewedTurns: reviewed.length, changed, speakers: labels, sides, seconds: secs }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
