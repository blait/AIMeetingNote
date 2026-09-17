/**
 * Reacts to `Transcribe Job State Change`, converts the raw output into
 * speaker-attributed dialogue, and hands off to summarization.
 *
 * EventBridge delivery for this event is best-effort, which is why ReaperFn
 * exists as a compensating control.
 */
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { getMeeting, updateMeeting } from '../lib/ddb';
import { renderDialogue, speakerLabels, toDialogue } from '../lib/diarize';
import type { TranscribeOutput } from '../lib/diarize';
import { getJson, putJson, putText } from '../lib/s3io';

const lambda = new LambdaClient({});
const SUMMARIZE_FN = process.env.SUMMARIZE_FUNCTION_NAME!;
/**
 * Hands off to the second-engine pass when configured.
 *
 * Falls back to summarizing directly when unset, so the pipeline behaves exactly as
 * it did before the GPU worker existed.
 */
const REFINE_FN = process.env.REFINE_FUNCTION_NAME ?? '';

interface JobStateChangeEvent {
  detail: {
    TranscriptionJobName?: string;
    TranscriptionJobStatus?: string;
    FailureReason?: string;
  };
}

/** Job names are `mtg_<meetingId>_<attempt>`; the id itself has no underscores. */
function meetingIdFromJobName(jobName: string): string | undefined {
  const m = /^mtg_(.+)_(\d+)$/.exec(jobName);
  return m?.[1];
}

export async function processCompletedJob(meetingId: string): Promise<void> {
  const meeting = await getMeeting(meetingId);
  if (!meeting) {
    console.error(`No meeting record for ${meetingId}`);
    return;
  }
  if (meeting.status === 'DONE' || meeting.status === 'SUMMARIZING') {
    console.log(`Meeting ${meetingId} already ${meeting.status}; skipping`);
    return;
  }

  // The output key is deterministic, so the happy path needs no API call to
  // discover where Transcribe wrote its result.
  const rawKey = `raw-transcripts/${meetingId}.json`;
  const raw = await getJson<TranscribeOutput>(rawKey);

  const turns = toDialogue(raw);
  const speakers = speakerLabels(turns);
  const dialogueKey = `transcripts/${meetingId}/dialogue.json`;
  const dialogueTextKey = `transcripts/${meetingId}/dialogue.md`;

  await putJson(dialogueKey, { turns, speakers });
  await putText(
    dialogueTextKey,
    renderDialogue(turns, {
      speakerMap: meeting.speakerMap,
      title: meeting.title,
      startUtc: meeting.startUtc,
      durationSec: meeting.durationSec,
    }),
    'text/markdown; charset=utf-8',
  );

  await updateMeeting(meetingId, {
    status: REFINE_FN ? 'REFINING' : 'SUMMARIZING',
    rawTranscriptKey: rawKey,
    dialogueKey,
    dialogueTextKey,
    speakers,
  });

  // Async invoke: the next stage takes minutes and must not hold this handler.
  await lambda.send(
    new InvokeCommand({
      FunctionName: REFINE_FN || SUMMARIZE_FN,
      InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify({ meetingId })),
    }),
  );

  console.log(`Dialogue ready for ${meetingId}: ${turns.length} turns, speakers=${speakers.join(',')}`);
}

export const handler = async (event: JobStateChangeEvent): Promise<void> => {
  const jobName = event.detail.TranscriptionJobName;
  const status = event.detail.TranscriptionJobStatus;
  if (!jobName) {
    console.warn('Event carried no TranscriptionJobName', JSON.stringify(event));
    return;
  }

  const meetingId = meetingIdFromJobName(jobName);
  if (!meetingId) {
    // Another workload in this account may also use Transcribe; ignore quietly.
    console.log(`Job ${jobName} is not ours; ignoring`);
    return;
  }

  if (status === 'FAILED') {
    const reason = event.detail.FailureReason ?? 'Unknown failure';
    console.error(`Job ${jobName} failed: ${reason}`);
    await updateMeeting(meetingId, { status: 'FAILED', failureReason: reason });
    return;
  }

  if (status !== 'COMPLETED') {
    console.log(`Job ${jobName} is ${status}; nothing to do`);
    return;
  }

  try {
    await processCompletedJob(meetingId);
  } catch (err) {
    const reason = `Post-processing failed: ${(err as Error).message}`;
    console.error(reason);
    await updateMeeting(meetingId, { status: 'FAILED', failureReason: reason });
    throw err;
  }
};
