/** Generates the meeting note, and the calendar title, from the dialogue. */
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { startIndexing } from '../lib/search-client';
import { getMeeting, updateMeeting } from '../lib/ddb';
import { formatOffset, renderDialogue } from '../lib/diarize';
import type { DialogueTurn, TranscribeOutput } from '../lib/diarize';
import { mergeWords, spansFromTurns, transcribeSpans, transcribeTurns } from '../lib/words';
import type { WordsDoc } from '../lib/words';
import {
  CHUNK_THRESHOLD_TOKENS,
  chunkDialogue,
  converse,
  converseDetailed,
  estimateTokens,
} from '../lib/bedrock';
import {
  buildChunkPrompt,
  buildCohereReconcilePrompt,
  buildGpuReconcilePrompt,
  buildSidesPrompt,
  parseSides,
  buildNotePrompt,
  buildReconcilePrompt,
  buildReducePrompt,
  parseReconciled,
  splitTitle,
} from '../lib/prompt';
import type { Side, SideContext } from '../lib/prompt';
import { getJson, getText, putJson, putText } from '../lib/s3io';

const lambda = new LambdaClient({});
const EXTRACT_FN = process.env.EXTRACT_FUNCTION_NAME;
const TASKS_FN = process.env.TASKS_FUNCTION_NAME;

/**
 * Starts the knowledge-graph extraction for a meeting whose note just landed.
 * Fire and forget: the graph is a view over notes, and its failure must never
 * cost the note, so nothing here can throw.
 */
/** Finds the meeting's to-dos, in the background; a failure is recorded, never thrown. */
async function startTaskExtraction(meetingId: string): Promise<void> {
  if (!TASKS_FN) return;
  try {
    await lambda.send(
      new InvokeCommand({ FunctionName: TASKS_FN, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ meetingId })) }),
    );
  } catch (err) {
    console.warn(`Could not start task extraction for ${meetingId}: ${(err as Error).message}`);
  }
}

async function startGraphExtraction(meetingId: string): Promise<void> {
  if (!EXTRACT_FN) return;
  try {
    await lambda.send(
      new InvokeCommand({
        FunctionName: EXTRACT_FN,
        InvocationType: 'Event',
        Payload: Buffer.from(JSON.stringify({ meetingId })),
      }),
    );
  } catch (err) {
    console.warn(`Could not start graph extraction for ${meetingId}: ${(err as Error).message}`);
  }
}

interface SummarizeEvent {
  /**
   * The meeting id, or — when the GPU worker's upload triggered this — the S3 key
   * it wrote. EventBridge cannot transform a key into an id, so the extraction
   * happens here.
   */
  meetingId: string;
  fromGpuUpload?: boolean;
}

/**
 * Output ceiling for one transcript-correction window.
 *
 * Each window restates its slice of the transcript, about as long as the input
 * (~6,000 characters of Korean, a little over 6k tokens). 48k leaves room for the
 * reasoning `low` effort still does, well inside Opus 5.5's 128k limit.
 */
const RECONCILE_MAX_TOKENS = 48_000;

/**
 * `qwen-transcripts/<meetingId>.turns.json` or `.failed` → `<meetingId>`, and which of
 * the two the worker wrote; anything else passes through as an id.
 */
function sourceOf(value: string): { meetingId: string; workerFailed: boolean } {
  const m = /^qwen-transcripts\/(.+?)\.(turns\.json|failed)$/.exec(value);
  return { meetingId: m?.[1] ?? value, workerFailed: m?.[2] === 'failed' };
}

export const handler = async (event: SummarizeEvent): Promise<void> => {
  const { meetingId, workerFailed } = sourceOf(event.meetingId);
  const meeting = await getMeeting(meetingId);
  if (!meeting) {
    console.error(`No meeting record for ${meetingId}`);
    return;
  }
  // The reaper may already have written the note from Transcribe alone. A result
  // arriving after that would only rewrite it — and discard any edits made since.
  if (event.fromGpuUpload && meeting.status === 'DONE') {
    console.warn(`Ignoring late GPU result for ${meetingId}; note already written`);
    return;
  }
  let refineFailure: string | undefined;
  if (workerFailed) {
    const marker = await getText(event.meetingId).catch(() => 'marker unreadable');
    refineFailure = marker.split('\n')[0]?.trim() || 'failed';
    console.error(
      `GPU transcription failed for ${meetingId}; writing the note from Transcribe alone. ` +
        `${marker.trim()} (log: qwen-transcripts/${meetingId}.log)`,
    );
  }
  if (!meeting.dialogueKey) {
    await updateMeeting(meetingId, {
      status: 'FAILED',
      failureReason: 'No dialogue to summarize',
    });
    return;
  }

  try {
    const dialogueDoc = await getJson<{ turns: DialogueTurn[]; speakers?: string[] }>(
      meeting.dialogueKey,
    );
    const { turns } = dialogueDoc;
    const transcribeLabels = dialogueDoc.speakers ?? [...new Set(turns.map((t) => t.speaker))];
    // No document heading here: this text is the model's input, and the prompt
    // supplies the meeting metadata separately.
    const dialogue = renderDialogue(turns, { speakerMap: meeting.speakerMap });

    const ctx = {
      // A user-supplied name is authoritative; otherwise the model titles it.
      title: meeting.titleOverride,
      attendees: meeting.attendees,
      startUtc: meeting.startUtc,
      durationSec: meeting.durationSec,
      speakers: transcribeLabels,
    };

    /**
     * What the GPU worker produced, when it did: Cohere's timed words (the engine
     * now), or Nemotron's speaker-attributed turns (before, and still selectable).
     *
     * Absent whenever the worker failed, was skipped, or has not finished — the GPU
     * engine improves the transcript but is not a dependency, so the note must still
     * be written from Transcribe alone.
     */
    const gpuDoc = meeting.gpuTurnsKey && !workerFailed
      ? await getJson<Partial<WordsDoc> & { turns?: DialogueTurn[] }>(meeting.gpuTurnsKey).catch((err) => {
          console.warn(`GPU transcript unreadable, using Transcribe only: ${err.message}`);
          return undefined;
        })
      : undefined;
    const cohereWords = gpuDoc?.words;
    const gpuTurns = gpuDoc?.turns;

    // Meetings processed before the switch to NVIDIA carry Qwen's plain text instead;
    // regenerating one of their notes still reconciles against it.
    const qwenText = !gpuTurns?.length && !cohereWords?.length && meeting.qwenTextKey && !workerFailed
      ? await getText(meeting.qwenTextKey).catch((err) => {
          console.warn(`Qwen transcript unreadable, using Transcribe only: ${err.message}`);
          return undefined;
        })
      : undefined;

    let reconciledTurns: DialogueTurn[] | undefined;
    // The labels of whichever transcript the reader ends up with — NVIDIA's when its
    // turns are used, Transcribe's otherwise — since these are what the UI offers to
    // name. Taken from the transcript every time rather than kept from the record: a
    // rerun that fell back to Transcribe would otherwise keep a previous run's
    // NVIDIA labels beside Transcribe's turns.
    let speakers = transcribeLabels;

    if (cohereWords?.length) {
      // Cohere's words, each given the speaker Transcribe heard at that moment; then
      // the model checks the words against Transcribe and reviews who said what.
      const raw = meeting.rawTranscriptKey
        ? await getJson<TranscribeOutput>(meeting.rawTranscriptKey).catch((err) => {
            console.warn(`Transcribe raw output unreadable; speakers from its turns: ${err.message}`);
            return undefined;
          })
        : undefined;
      // Without the raw output, its turns still say who spoke from when.
      const spans = raw ? transcribeSpans(raw) : spansFromTurns(turns);
      const merged = mergeWords(cohereWords, spans);
      const labels = [...new Set(merged.map((t) => t.speaker))];
      speakers = labels;
      console.log(
        `Cohere words ${cohereWords.length} (collapsed ${gpuDoc?.collapsed ?? 0}, unaligned ${gpuDoc?.unaligned ?? 0}) → ` +
          `${merged.length} turns, ${labels.length} speakers`,
      );
      // The reference at the same grain as the Cohere turns, when Transcribe's words are still there.
      const reference = raw ? transcribeTurns(raw) : turns;
      const reviewed = await reconcileInWindows(
        merged,
        (windows) => timeSlices(windows, reference, true),
        (window, slice) => buildCohereReconcilePrompt(window, slice, { ...ctx, speakers: labels, speakerLabels: labels }),
      );
      // Only the cast the prompt named: a label the model made up goes to the speaker before it.
      reconciledTurns = reviewed?.map((t, i, all) => ({
        ...t,
        speaker: labels.includes(t.speaker) ? t.speaker : (all.slice(0, i).reverse().find((p) => labels.includes(p.speaker))?.speaker ?? labels[0]!),
      }));
    } else if (gpuTurns?.length) {
      const labels = [...new Set(gpuTurns.map((t) => t.speaker))];
      speakers = labels;
      reconciledTurns = await reconcileInWindows(
        gpuTurns,
        (windows) => timeSlices(windows, turns),
        (window, slice) =>
          buildGpuReconcilePrompt(window, slice, { ...ctx, speakers: labels, speakerLabels: labels }),
      );
    } else if (qwenText?.trim()) {
      reconciledTurns = await reconcileInWindows(
        turns,
        (windows) => proportionalSlices(windows, qwenText),
        (window, slice) => buildReconcilePrompt(window, slice, { ...ctx, speakerLabels: transcribeLabels }),
      );
      if (!reconciledTurns) {
        console.warn('Reconcile produced nothing usable; keeping Transcribe turns');
      }
    }

    // The note reads the corrected text when there is one — cleaner input than either
    // raw transcript, and no second reconciliation for the model to do. Who sat on
    // which side is decided alongside, from the same transcript; a choice the user
    // made by hand is theirs and stays.
    const finalTurns = reconciledTurns ?? turns;
    const [raw, speakerSides] = await Promise.all([
      notePass(
        reconciledTurns ? renderDialogue(reconciledTurns, { speakerMap: meeting.speakerMap }) : dialogue,
        { ...ctx, speakers },
      ),
      meeting.speakerSidesEdited
        ? Promise.resolve(meeting.speakerSides)
        : classifySides(finalTurns, meeting.speakerMap ?? {}, { ...ctx, teams: meeting.teams ?? (meeting.teamId ? [meeting.teamId] : []) }),
    ]);

    const { title, body } = splitTitle(raw);
    const noteKey = `notes/${meetingId}/note.md`;
    await putText(noteKey, body, 'text/markdown; charset=utf-8');

    // The corrected transcript replaces what the reader sees, but the original
    // Transcribe turns stay in `dialogueKey` so a bad reconcile is recoverable.
    let reconciledKey: string | undefined;
    if (reconciledTurns) {
      reconciledKey = `transcripts/${meetingId}/reconciled.json`;
      await putJson(reconciledKey, { turns: reconciledTurns });
      await putText(
        `transcripts/${meetingId}/reconciled.md`,
        renderDialogue(reconciledTurns, {
          speakerMap: meeting.speakerMap,
          title: meeting.titleOverride ?? title,
          startUtc: meeting.startUtc,
          durationSec: meeting.durationSec,
        }),
        'text/markdown; charset=utf-8',
      );
    }

    await updateMeeting(meetingId, {
      status: 'DONE',
      noteKey,
      notePreview: body.slice(0, 500),
      reconciledKey,
      // The generated title labels the calendar block, unless the user named it.
      title: meeting.titleOverride ?? title ?? meeting.originalFilename,
      failureReason: undefined,
      // Cleared once the second engine has contributed; otherwise the reason stands —
      // the worker's exit status from its marker, or `timeout` set by the reaper.
      refineFailure: reconciledKey ? undefined : (refineFailure ?? meeting.refineFailure),
      speakers,
      speakerSides,
      ...(workerFailed ? { gpuTurnsKey: undefined } : {}),
    });

    console.log(`Note written for ${meetingId}: title="${title ?? '(none)'}" ${body.length} chars`);
    await startGraphExtraction(meetingId);
    await startIndexing({ op: 'index', meetingId });
    await startTaskExtraction(meetingId);
  } catch (err) {
    const reason = `Summarization failed: ${(err as Error).message}`;
    console.error(reason);
    await updateMeeting(meetingId, { status: 'FAILED', failureReason: reason });
    throw err;
  }
};

/**
 * Corrects the transcript in windows, so a long meeting cannot be truncated.
 *
 * A single call cannot do this. The reply has to restate the whole transcript, which
 * is ~25k output tokens for a 59-minute meeting, and the first version of this hit the
 * ceiling and returned only the opening three minutes. Worse, the code kept that
 * fragment: a 24,590-character meeting became 860 characters and the note was written
 * from the first few minutes as if that were the whole conversation. Silently
 * discarding 96% of a meeting is far worse than not correcting it at all.
 *
 * So the work is split by speaker turn, each window carrying its own slice of both
 * transcripts. A window that fails or comes back unparseable falls back to its
 * original turns — those of the base transcript, whose speakers the result keeps —
 * so the meeting stays complete either way.
 *
 * `turns` is the base transcript; `slicesFor` cuts the other engine's text into one
 * slice per window, and `promptFor` builds the request from a window and its slice.
 */
export async function reconcileInWindows(
  turns: DialogueTurn[],
  slicesFor: (windows: DialogueTurn[][]) => string[],
  promptFor: (window: string, slice: string) => string,
): Promise<DialogueTurn[] | undefined> {
  /**
   * Characters of base dialogue per window.
   *
   * Sized so the reply stays well inside the output ceiling: the corrected text is
   * about as long as the input, and Korean runs near one token per character.
   */
  const WINDOW_CHARS = 6_000;

  const windows: DialogueTurn[][] = [];
  let current: DialogueTurn[] = [];
  let size = 0;
  for (const turn of turns) {
    // Turn boundaries are kept intact: splitting mid-turn would hand the model half
    // a sentence and lose the speaker attribution that is the whole point.
    if (size > 0 && size + turn.text.length > WINDOW_CHARS) {
      windows.push(current);
      current = [];
      size = 0;
    }
    current.push(turn);
    size += turn.text.length;
  }
  if (current.length) windows.push(current);

  console.log(`Reconciling in ${windows.length} window(s)`);

  // Slices are computed up front so the windows can run concurrently: sequentially,
  // a three-hour meeting would need more than Lambda's 15-minute ceiling.
  const slices = slicesFor(windows);
  const jobs = windows.map((window, i) => ({ window, slice: slices[i] ?? '' }));

  /**
   * Windows run a couple at a time, not all at once.
   *
   * Firing every window in parallel made all of them contend for the same model and
   * exhaust their retries together — a four-window meeting failed outright with
   * `ServiceUnavailableException` on all four. Two in flight keeps the wall-clock win
   * over sequential while leaving the retry budget room to absorb a busy model.
   */
  const CONCURRENCY = 2;

  const runWindow = async (
    { window, slice }: { window: DialogueTurn[]; slice: string },
    i: number,
  ): Promise<DialogueTurn[]> => {
    try {
      const result = await converseDetailed(
        promptFor(renderDialogue(window, {}), slice),
        RECONCILE_MAX_TOKENS,
        // Correction, not analysis: see `ConverseOptions.effort`.
        { effort: 'low' },
      );
      const parsed = parseReconciled(result.text);
      if (result.truncated || !parsed?.length) {
        // Keep this window's original turns rather than dropping the stretch of
        // meeting it covers.
        console.warn(
          `Window ${i + 1}/${windows.length} unusable (truncated=${result.truncated}); keeping originals`,
        );
        return window;
      }
      return parsed;
    } catch (err) {
      console.warn(`Window ${i + 1}/${windows.length} failed: ${(err as Error).message}`);
      return window;
    }
  };

  const results: DialogueTurn[][] = [];
  for (let i = 0; i < jobs.length; i += CONCURRENCY) {
    const batch = jobs.slice(i, i + CONCURRENCY);
    results.push(...(await Promise.all(batch.map((job, n) => runWindow(job, i + n)))));
  }

  // Ordered by window, so the transcript still reads front to back.
  const out = results.flat();
  return out.length ? out : undefined;
}

/**
 * Transcribe's lines for each window of GPU turns, divided by time.
 *
 * Both transcripts carry times, so each window gets the Transcribe turns that start
 * between its own first turn and the next window's — the first window from zero, the
 * last to the end. Every line lands in exactly one window: overlapping the ranges
 * would hand a line to two windows, and the instruction to keep lines only
 * Transcribe has would then write it twice. Speakers are left out on purpose; see
 * `buildGpuReconcilePrompt`.
 */
export function timeSlices(windows: DialogueTurn[][], reference: DialogueTurn[], withSpeakers = false): string[] {
  const starts = windows.map((w, i) => (i === 0 ? -Infinity : (w[0]?.startSec ?? 0)));
  return windows.map((_, i) => {
    const from = starts[i] ?? -Infinity;
    const to = starts[i + 1] ?? Infinity;
    return reference
      .filter((t) => t.startSec >= from && t.startSec < to)
      .map((t) => `[${formatOffset(t.startSec)}] ${withSpeakers ? `${t.speaker}: ` : ''}${t.text}`)
      .join('\n');
  });
}

/**
 * AWS side or customer side, per speaker — the transcript puts customers on the left
 * and AWS on the right.
 *
 * The model reads the whole reviewed transcript; a failure leaves the sides unset,
 * and the transcript falls back to its old layout rather than costing the note.
 */
export async function classifySides(
  turns: DialogueTurn[],
  names: Record<string, string>,
  ctx: SideContext,
): Promise<Record<string, Side> | undefined> {
  const labels = [...new Set(turns.map((t) => t.speaker))];
  if (!labels.length) return undefined;
  const total = turns.reduce((n, t) => n + t.text.length, 0) || 1;
  const speakers = labels.map((label) => ({
    label,
    name: names[label],
    share: turns.filter((t) => t.speaker === label).reduce((n, t) => n + t.text.length, 0) / total,
  }));
  // The whole meeting, so a speaker's side is read in context — who asks, who answers,
  // who says "저희" about what. A dozen sampled lines each decided differently from
  // run to run. Past SIDES_MAX_CHARS (some three hours of talk), an even spread of it.
  const SIDES_MAX_CHARS = 120_000;
  const keep = total > SIDES_MAX_CHARS ? Math.ceil(total / SIDES_MAX_CHARS) : 1;
  const transcript = turns
    .filter((_, i) => i % keep === 0)
    .map((t) => `[${formatOffset(t.startSec)}] ${t.speaker}: ${t.text}`)
    .join('\n');
  try {
    const { text } = await converseDetailed(buildSidesPrompt(speakers, transcript, ctx), 16_000, { effort: 'medium' });
    const sides = parseSides(text, labels);
    console.log(`Sides: ${JSON.stringify(sides)}`);
    return sides;
  } catch (err) {
    console.warn(`Could not decide speaker sides: ${(err as Error).message}`);
    return undefined;
  }
}

/**
 * Qwen's text for each window, divided proportionally by character count.
 *
 * Qwen's text has no turn structure, so there is nothing better to cut on. The split
 * lands mid-sentence, which is fine: the prompt asks the model to align by content,
 * and each window's slice covers the same stretch of audio.
 */
function proportionalSlices(windows: DialogueTurn[][], qwenText: string): string[] {
  const totalChars = windows.flat().reduce((n, t) => n + t.text.length, 0) || 1;
  let at = 0;
  return windows.map((window) => {
    const share = window.reduce((n, t) => n + t.text.length, 0) / totalChars;
    // A 15% overlap on the tail gives the model context past its own boundary.
    const slice = qwenText.slice(at, at + Math.round(qwenText.length * share * 1.15));
    at += Math.round(qwenText.length * share);
    return slice;
  });
}

/**
 * Writes the note from a single transcript.
 *
 * The path taken when there is no GPU transcript to reconcile against, and the
 * fallback when reconciling overruns the token ceiling.
 */
export async function notePass(
  dialogue: string,
  ctx: Parameters<typeof buildNotePrompt>[1],
): Promise<string> {
  if (estimateTokens(dialogue) > CHUNK_THRESHOLD_TOKENS) {
    return mapReduce(dialogue, ctx, 120_000);
  }
  const result = await converseDetailed(buildNotePrompt(dialogue, ctx));
  if (!result.truncated) return result.text;
  // The note outgrew even the generous ceiling. Falling back keeps each individual
  // response short; returning the truncated text would hand back a note that stops
  // mid-sentence with no visible sign of it.
  console.warn('Single-pass note hit the token limit; falling back to map-reduce');
  return mapReduce(dialogue, ctx, 40_000);
}

/** Summarizes in windows, then merges — for transcripts too long for one pass. */
async function mapReduce(
  dialogue: string,
  ctx: Parameters<typeof buildNotePrompt>[1],
  windowChars: number,
): Promise<string> {
  const chunks = chunkDialogue(dialogue, windowChars);
  console.log(`Summarizing in ${chunks.length} windows`);
  const partials: string[] = [];
  for (const [i, chunk] of chunks.entries()) {
    partials.push(await converse(buildChunkPrompt(chunk, i, chunks.length), 4096));
  }
  return converse(buildReducePrompt(partials, ctx));
}
