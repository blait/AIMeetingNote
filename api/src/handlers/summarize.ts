/** Generates the meeting note, and the calendar title, from the dialogue. */
import { getMeeting, updateMeeting } from '../lib/ddb';
import { renderDialogue } from '../lib/diarize';
import type { DialogueTurn } from '../lib/diarize';
import {
  CHUNK_THRESHOLD_TOKENS,
  chunkDialogue,
  converse,
  converseDetailed,
  estimateTokens,
} from '../lib/bedrock';
import {
  buildChunkPrompt,
  buildNotePrompt,
  buildReconcilePrompt,
  buildReducePrompt,
  parseReconciled,
  splitTitle,
} from '../lib/prompt';
import { getJson, getText, putJson, putText } from '../lib/s3io';

interface SummarizeEvent {
  /**
   * The meeting id, or — when the GPU worker's upload triggered this — the S3 key
   * it wrote. EventBridge cannot transform a key into an id, so the extraction
   * happens here.
   */
  meetingId: string;
  fromQwenUpload?: boolean;
}

/**
 * Output ceiling for the transcript-correction call.
 *
 * The reply restates the entire transcript, so the budget scales with meeting
 * length: measured at ~25k tokens of Korean text for a 59-minute recording. 48k
 * leaves room for the longest meetings without reaching Sonnet's 64k limit.
 */
const RECONCILE_MAX_TOKENS = 48_000;

/** `qwen-transcripts/<meetingId>.txt` → `<meetingId>`; anything else passes through. */
function meetingIdOf(value: string): string {
  const m = /^qwen-transcripts\/(.+)\.txt$/.exec(value);
  return m?.[1] ?? value;
}

export const handler = async (event: SummarizeEvent): Promise<void> => {
  const meetingId = meetingIdOf(event.meetingId);
  const meeting = await getMeeting(meetingId);
  if (!meeting) {
    console.error(`No meeting record for ${meetingId}`);
    return;
  }
  if (!meeting.dialogueKey) {
    await updateMeeting(meetingId, {
      status: 'FAILED',
      failureReason: 'No dialogue to summarize',
    });
    return;
  }

  try {
    const { turns } = await getJson<{ turns: DialogueTurn[] }>(meeting.dialogueKey);
    // No document heading here: this text is the model's input, and the prompt
    // supplies the meeting metadata separately.
    const dialogue = renderDialogue(turns, { speakerMap: meeting.speakerMap });

    const ctx = {
      // A user-supplied name is authoritative; otherwise the model titles it.
      title: meeting.titleOverride,
      attendees: meeting.attendees,
      startUtc: meeting.startUtc,
      durationSec: meeting.durationSec,
      speakers: meeting.speakers,
    };

    /**
     * Qwen's transcript, when the GPU worker produced one.
     *
     * Absent whenever the worker failed, was skipped, or has not finished — a
     * second engine is an accuracy improvement, not a dependency, so the note
     * must still be written from Transcribe alone.
     */
    const qwenText = meeting.qwenTextKey
      ? await getText(meeting.qwenTextKey).catch((err) => {
          console.warn(`Qwen transcript unreadable, using Transcribe only: ${err.message}`);
          return undefined;
        })
      : undefined;

    let raw: string;
    let reconciledTurns: DialogueTurn[] | undefined;

    if (qwenText?.trim()) {
      const speakerLabels = meeting.speakers ?? [...new Set(turns.map((t) => t.speaker))];
      reconciledTurns = await reconcileInWindows(turns, qwenText, {
        ...ctx,
        speakerLabels,
      });
      if (!reconciledTurns) {
        console.warn('Reconcile produced nothing usable; keeping Transcribe turns');
      }

      // The note reads the corrected text when there is one — cleaner input than
      // either raw transcript, and no second reconciliation for the model to do.
      const noteSource = reconciledTurns
        ? renderDialogue(reconciledTurns, { speakerMap: meeting.speakerMap })
        : dialogue;
      raw = await notePass(noteSource, ctx);
    } else {
      raw = await notePass(dialogue, ctx);
    }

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
    });

    console.log(`Note written for ${meetingId}: title="${title ?? '(none)'}" ${body.length} chars`);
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
 * original Transcribe turns, which keeps the meeting complete either way.
 */
async function reconcileInWindows(
  turns: DialogueTurn[],
  qwenText: string,
  ctx: Parameters<typeof buildReconcilePrompt>[2],
): Promise<DialogueTurn[] | undefined> {
  /**
   * Characters of Transcribe dialogue per window.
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

  // Qwen's text has no turn structure, so it is divided proportionally by character
  // count. The split lands mid-sentence, which is fine: the prompt asks the model to
  // align by content, and each window's slice covers the same stretch of audio.
  const totalChars = turns.reduce((n, t) => n + t.text.length, 0) || 1;
  let qwenAt = 0;

  // Slices are computed up front so the windows can run concurrently: sequentially,
  // a three-hour meeting would need more than Lambda's 15-minute ceiling.
  const jobs = windows.map((window) => {
    const share = window.reduce((n, t) => n + t.text.length, 0) / totalChars;
    // A 15% overlap on the tail gives the model context past its own boundary.
    const take = Math.round(qwenText.length * share * 1.15);
    const slice = qwenText.slice(qwenAt, qwenAt + take);
    qwenAt += Math.round(qwenText.length * share);
    return { window, slice };
  });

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
        buildReconcilePrompt(renderDialogue(window, {}), slice, ctx),
        RECONCILE_MAX_TOKENS,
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
 * Writes the note from a single transcript.
 *
 * The path taken when there is no Qwen transcript to reconcile against, and the
 * fallback when reconciling overruns the token ceiling.
 */
async function notePass(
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
