/** Transcribe job control, kept in one place so job settings stay consistent. */
import {
  GetTranscriptionJobCommand,
  StartTranscriptionJobCommand,
  TranscribeClient,
} from '@aws-sdk/client-transcribe';
import type { LanguageCode } from '@aws-sdk/client-transcribe';

const client = new TranscribeClient({});

/** Korean, since the meetings are Korean with English technical loanwords. */
const LANGUAGE_CODE = (process.env.TRANSCRIBE_LANGUAGE ?? 'ko-KR') as LanguageCode;

/** Transcribe accepts 2–10 for batch diarization; 10 unless the count is known. */
const MAX_SPEAKERS = 10;

export async function StartTranscriptionCommand(args: {
  jobName: string;
  mediaUri: string;
  outputBucket: string;
  outputKey: string;
}): Promise<void> {
  await client.send(
    new StartTranscriptionJobCommand({
      TranscriptionJobName: args.jobName,
      LanguageCode: LANGUAGE_CODE,
      // `m4a` is a supported MediaFormat, so no server-side transcoding is needed.
      MediaFormat: 'm4a',
      Media: { MediaFileUri: args.mediaUri },
      OutputBucketName: args.outputBucket,
      OutputKey: args.outputKey,
      Settings: {
        ShowSpeakerLabels: true,
        MaxSpeakerLabels: MAX_SPEAKERS,
      },
    }),
  );
}

export async function getJob(jobName: string): Promise<{
  status?: string;
  failureReason?: string;
} | undefined> {
  try {
    const res = await client.send(
      new GetTranscriptionJobCommand({ TranscriptionJobName: jobName }),
    );
    return {
      status: res.TranscriptionJob?.TranscriptionJobStatus,
      failureReason: res.TranscriptionJob?.FailureReason,
    };
  } catch (err) {
    // A job deleted or never created reads as "gone", which the reaper treats
    // as a failure rather than retrying forever.
    console.warn(`GetTranscriptionJob(${jobName}) failed: ${(err as Error).message}`);
    return undefined;
  }
}
