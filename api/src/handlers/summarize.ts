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
  buildReducePrompt,
  splitTitle,
} from '../lib/prompt';
import { getJson, putText } from '../lib/s3io';

interface SummarizeEvent {
  meetingId: string;
}

export const handler = async (event: SummarizeEvent): Promise<void> => {
  const { meetingId } = event;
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

    let raw: string;
    if (estimateTokens(dialogue) > CHUNK_THRESHOLD_TOKENS) {
      raw = await mapReduce(dialogue, ctx, 120_000);
    } else {
      const result = await converseDetailed(buildNotePrompt(dialogue, ctx));
      if (result.truncated) {
        // The note outgrew even the generous ceiling. Falling back keeps each
        // individual response short; returning the truncated text would hand
        // back a note that stops mid-sentence with no visible sign of it.
        console.warn('Single-pass note hit the token limit; falling back to map-reduce');
        raw = await mapReduce(dialogue, ctx, 40_000);
      } else {
        raw = result.text;
      }
    }

    const { title, body } = splitTitle(raw);
    const noteKey = `notes/${meetingId}/note.md`;
    await putText(noteKey, body, 'text/markdown; charset=utf-8');

    await updateMeeting(meetingId, {
      status: 'DONE',
      noteKey,
      notePreview: body.slice(0, 500),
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
