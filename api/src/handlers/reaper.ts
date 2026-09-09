/**
 * Reconciles meetings stuck mid-pipeline.
 *
 * `Transcribe Job State Change` delivery is best-effort, so a dropped event
 * would otherwise leave a meeting reading TRANSCRIBING forever. This is a
 * required part of the design, not defensive garnish.
 */
import { listAllMeetings, listOwners, updateMeeting } from '../lib/ddb';
import { getJob } from './transcribe-client';
import { processCompletedJob } from './transcribe-complete';

/** A 59-minute file transcribes in well under this; beyond it, something is wrong. */
const TRANSCRIBE_DEADLINE_MS = 60 * 60 * 1000;
const SUMMARIZE_DEADLINE_MS = 20 * 60 * 1000;

export const handler = async (): Promise<{ reconciled: number }> => {
  const owners = await listOwners();
  if (owners.length === 0) return { reconciled: 0 };

  let total = 0;
  for (const owner of owners) total += await reapOwner(owner);
  if (total > 0) console.log(`Reconciled ${total} meeting(s)`);
  return { reconciled: total };
};

async function reapOwner(owner: string): Promise<number> {
  const meetings = await listAllMeetings(owner);
  const now = Date.now();
  let reconciled = 0;

  for (const m of meetings) {
    const age = now - Date.parse(m.updatedAt);

    if (m.status === 'TRANSCRIBING' && age > TRANSCRIBE_DEADLINE_MS) {
      if (!m.jobName) {
        await updateMeeting(m.meetingId, {
          status: 'FAILED',
          failureReason: 'Stuck in TRANSCRIBING with no job name',
        });
        reconciled++;
        continue;
      }

      const job = await getJob(m.jobName);
      if (!job) {
        await updateMeeting(m.meetingId, {
          status: 'FAILED',
          failureReason: `Transcription job ${m.jobName} not found`,
        });
        reconciled++;
      } else if (job.status === 'COMPLETED') {
        // The completion event never arrived — finish the work here.
        console.log(`Reaping completed job ${m.jobName} whose event was lost`);
        await processCompletedJob(m.meetingId);
        reconciled++;
      } else if (job.status === 'FAILED') {
        await updateMeeting(m.meetingId, {
          status: 'FAILED',
          failureReason: job.failureReason ?? 'Transcription failed',
        });
        reconciled++;
      } else {
        console.log(`Job ${m.jobName} is still ${job.status} after ${Math.round(age / 60000)}m`);
      }
    }

    if (m.status === 'SUMMARIZING' && age > SUMMARIZE_DEADLINE_MS) {
      await updateMeeting(m.meetingId, {
        status: 'FAILED',
        failureReason: 'Summarization did not complete in time — retry from the UI',
      });
      reconciled++;
    }
  }

  return reconciled;
}
