/**
 * Reconciles meetings stuck mid-pipeline.
 *
 * `Transcribe Job State Change` delivery is best-effort, so a dropped event
 * would otherwise leave a meeting reading TRANSCRIBING forever. This is a
 * required part of the design, not defensive garnish.
 */
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { listAllMeetings, listTeams, updateMeeting } from '../lib/ddb';
import { getJob } from './transcribe-client';
import { processCompletedJob } from './transcribe-complete';

const lambda = new LambdaClient({});
const SUMMARIZE_FN = process.env.SUMMARIZE_FUNCTION_NAME!;

/** A 59-minute file transcribes in well under this; beyond it, something is wrong. */
const TRANSCRIBE_DEADLINE_MS = 60 * 60 * 1000;
const SUMMARIZE_DEADLINE_MS = 20 * 60 * 1000;
/**
 * How long to wait for the GPU worker.
 *
 * The worker kills itself at 60 minutes, so this sits above that: past it, no
 * transcript is coming and the meeting proceeds without one.
 */
const REFINE_DEADLINE_MS = 70 * 60 * 1000;

export const handler = async (): Promise<{ reconciled: number }> => {
  const teams = await listTeams();
  if (teams.length === 0) return { reconciled: 0 };

  let total = 0;
  for (const teamId of teams) total += await reapTeam(teamId);
  if (total > 0) console.log(`Reconciled ${total} meeting(s)`);
  return { reconciled: total };
};

async function reapTeam(teamId: string): Promise<number> {
  const meetings = await listAllMeetings(teamId);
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

    /**
     * A GPU worker that never delivered.
     *
     * Spot capacity can vanish, an instance can fail to boot, transcription can
     * hang. None of that should cost the meeting: Transcribe's transcript is
     * already in hand, so drop the GPU engine and summarize from one source.
     * Its key is cleared so summarize does not wait on a file that will never
     * arrive.
     */
    if (m.status === 'REFINING' && age > REFINE_DEADLINE_MS) {
      console.warn(`Refine timed out for ${m.meetingId}; summarizing from Transcribe alone`);
      await updateMeeting(m.meetingId, {
        status: 'SUMMARIZING',
        gpuTurnsKey: undefined,
        qwenTextKey: undefined,
        refineFailure: 'timeout',
      });
      await lambda.send(
        new InvokeCommand({
          FunctionName: SUMMARIZE_FN,
          InvocationType: 'Event',
          Payload: Buffer.from(JSON.stringify({ meetingId: m.meetingId })),
        }),
      );
      reconciled++;
      continue;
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
