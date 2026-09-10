/**
 * Triggered by EventBridge when an object lands under `uploads/`.
 *
 * Settles the meeting's place on the calendar (start time and duration) and
 * starts the Transcribe job. The upload request already supplied a start time,
 * so this only fills gaps: the duration, and a start time for files uploaded
 * without one.
 */
import { S3Client } from '@aws-sdk/client-s3';
import { startTranscription } from './transcribe-client';
import { getMeeting, keys, updateMeeting } from '../lib/ddb';
import type { MeetingItem, TimeSource } from '../lib/ddb';
import { mayContainMvhd, resolveMediaFormat } from '../lib/media';
import type { MediaFormat } from '../lib/media';
import { readMp4Meta, s3ObjectSize, s3RangeReader } from '../lib/mp4meta';

const s3 = new S3Client({});
const DATA_BUCKET = process.env.DATA_BUCKET!;

interface S3ObjectCreatedEvent {
  detail: {
    bucket: { name: string };
    object: { key: string; size?: number };
  };
}

/**
 * S3 event notifications URL-encode keys, rendering spaces as `+`. Keys are
 * slugified at presign time so this should be a no-op, but decoding defensively
 * costs nothing and this is the classic source of phantom NoSuchKey errors.
 */
function decodeKey(key: string): string {
  return decodeURIComponent(key.replace(/\+/g, ' '));
}

/** `uploads/<meetingId>/<filename>` */
function meetingIdFromKey(key: string): string | undefined {
  const parts = key.split('/');
  return parts[0] === 'uploads' && parts[1] ? parts[1] : undefined;
}

/** Resolves start time and duration, preferring the most trustworthy source. */
function settleTiming(
  meeting: MeetingItem,
  container: { creationUtc?: string; durationSec?: number },
  uploadedAtMs: number,
): { startUtc: string; endUtc: string; durationSec: number; timeSource: TimeSource } {
  // The container is the only reliable source for how long the audio runs.
  const durationSec = container.durationSec ?? meeting.durationSec ?? 0;

  // A time the user picked, or that the recorder observed directly, outranks
  // anything inferred from the file.
  if (meeting.timeSource === 'user' || meeting.timeSource === 'recorder') {
    const startMs = Date.parse(meeting.startUtc);
    return {
      startUtc: new Date(startMs).toISOString(),
      endUtc: new Date(startMs + durationSec * 1000).toISOString(),
      durationSec,
      timeSource: meeting.timeSource,
    };
  }

  // Otherwise fall back to the container's own timestamp. Never file mtime:
  // that records when the file was copied, which on the sample recording was
  // four days after the meeting.
  if (container.creationUtc) {
    const startMs = Date.parse(container.creationUtc);
    return {
      startUtc: new Date(startMs).toISOString(),
      endUtc: new Date(startMs + durationSec * 1000).toISOString(),
      durationSec,
      timeSource: 'mvhd',
    };
  }

  // Weakest case: assume the upload followed the recording immediately.
  const startMs = uploadedAtMs - durationSec * 1000;
  return {
    startUtc: new Date(startMs).toISOString(),
    endUtc: new Date(uploadedAtMs).toISOString(),
    durationSec,
    timeSource: 'upload',
  };
}

export const handler = async (event: S3ObjectCreatedEvent): Promise<void> => {
  const key = decodeKey(event.detail.object.key);
  const meetingId = meetingIdFromKey(key);
  if (!meetingId) {
    console.warn(`Ignoring object outside uploads/<id>/: ${key}`);
    return;
  }

  const meeting = await getMeeting(meetingId);
  if (!meeting) {
    console.error(`No meeting record for ${meetingId}; key=${key}`);
    return;
  }
  // EventBridge can deliver more than once; a repeat must not restart a job.
  if (meeting.status !== 'PENDING_UPLOAD' && meeting.status !== 'FAILED') {
    console.log(`Meeting ${meetingId} already at ${meeting.status}; skipping`);
    return;
  }

  const uploadedAtMs = Date.now();
  const mediaFormat: MediaFormat | undefined =
    (meeting.mediaFormat as MediaFormat | undefined) ?? resolveMediaFormat(undefined, key);

  if (!mediaFormat) {
    const reason = `Unsupported media format for ${key}`;
    console.error(reason);
    await updateMeeting(meetingId, { status: 'FAILED', failureReason: reason });
    return;
  }

  // Only MP4-family containers carry an mvhd atom worth reading.
  let container: { creationUtc?: string; durationSec?: number } = {};
  if (mayContainMvhd(mediaFormat)) {
    try {
      const size = event.detail.object.size ?? (await s3ObjectSize(s3, DATA_BUCKET, key));
      container = await readMp4Meta(s3RangeReader(s3, DATA_BUCKET, key), size);
      console.log(`Container metadata: ${JSON.stringify(container)}`);
    } catch (err) {
      // Recoverable: the timing falls back to what the user supplied.
      console.warn(`Could not parse container metadata for ${key}: ${(err as Error).message}`);
    }
  }

  const timing = settleTiming(meeting, container, uploadedAtMs);

  const attempt = (meeting.attempt ?? 0) + 1;
  // Job names must be unique per account, so a retry gets a fresh suffix.
  const jobName = `mtg_${meetingId}_${attempt}`;

  await updateMeeting(meetingId, {
    status: 'TRANSCRIBING',
    audioKey: key,
    mediaFormat,
    startUtc: timing.startUtc,
    endUtc: timing.endUtc,
    durationSec: timing.durationSec,
    timeSource: timing.timeSource,
    uploadedAtMs,
    jobName,
    attempt,
    failureReason: undefined,
    // The calendar index is keyed by TEAM, not by uploader. Passing `owner` here
    // wrote TEAM#<sub>, which no query ever looks for, so the meeting vanished
    // from the list the moment ingest touched it.
    ...keys.gsi1(meeting.teamId ?? `personal-${meeting.owner}`, timing.startUtc),
  });

  await startTranscription({
    jobName,
    mediaUri: `s3://${DATA_BUCKET}/${key}`,
    mediaFormat,
    outputBucket: DATA_BUCKET,
    outputKey: `raw-transcripts/${meetingId}.json`,
  });

  console.log(
    `Started ${jobName}: format=${mediaFormat} start=${timing.startUtc} ` +
      `duration=${timing.durationSec}s source=${timing.timeSource}`,
  );
};
