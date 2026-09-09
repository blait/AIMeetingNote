/** Generates the meeting note from the dialogue via Bedrock. */
import {
  allCalendarEvents,
  getMeeting,
  updateMeeting,
} from '../lib/ddb';
import { renderDialogue } from '../lib/diarize';
import type { DialogueTurn } from '../lib/diarize';
import {
  CHUNK_THRESHOLD_TOKENS,
  chunkDialogue,
  converse,
  converseDetailed,
  estimateTokens,
} from '../lib/bedrock';
import { buildChunkPrompt, buildNotePrompt, buildReducePrompt } from '../lib/prompt';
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
    const dialogue = renderDialogue(turns, meeting.speakerMap ?? {});

    // Attendees from the matched calendar event let the model put real names to
    // the speaker labels.
    let attendees: string[] | undefined;
    if (meeting.calendarEventId) {
      const events = await allCalendarEvents(meeting.owner);
      attendees = events.find((e) => e.eventId === meeting.calendarEventId)?.attendees;
    }

    const ctx = {
      title: meeting.title,
      attendees,
      startUtc: meeting.recStartUtc,
      durationSec: meeting.durationSec,
      speakers: meeting.speakers,
    };

    let note: string;
    if (estimateTokens(dialogue) > CHUNK_THRESHOLD_TOKENS) {
      // Only reachable for multi-hour concatenations; a single Transcribe job
      // caps at 4 hours and fits one pass.
      const chunks = chunkDialogue(dialogue);
      console.log(`Dialogue is long; summarizing in ${chunks.length} windows`);
      const partials: string[] = [];
      for (const [i, chunk] of chunks.entries()) {
        partials.push(await converse(buildChunkPrompt(chunk, i, chunks.length), 4096));
      }
      note = await converse(buildReducePrompt(partials, ctx));
    } else {
      const result = await converseDetailed(buildNotePrompt(dialogue, ctx));
      if (result.truncated) {
        // The note outgrew even the generous ceiling. Rather than hand back a
        // note that stops mid-sentence, fall back to per-window summaries and
        // reduce, which keeps each individual response comfortably short.
        console.warn('Single-pass note hit the token limit; falling back to map-reduce');
        const chunks = chunkDialogue(dialogue, 40_000);
        const partials: string[] = [];
        for (const [i, chunk] of chunks.entries()) {
          partials.push(await converse(buildChunkPrompt(chunk, i, chunks.length), 4096));
        }
        note = await converse(buildReducePrompt(partials, ctx));
      } else {
        note = result.text;
      }
    }

    const noteKey = `notes/${meetingId}/note.md`;
    await putText(noteKey, note, 'text/markdown; charset=utf-8');

    await updateMeeting(meetingId, {
      status: 'DONE',
      noteKey,
      notePreview: note.slice(0, 500),
      failureReason: undefined,
    });

    console.log(`Note written for ${meetingId} (${note.length} chars)`);
  } catch (err) {
    const reason = `Summarization failed: ${(err as Error).message}`;
    console.error(reason);
    await updateMeeting(meetingId, { status: 'FAILED', failureReason: reason });
    throw err;
  }
};
