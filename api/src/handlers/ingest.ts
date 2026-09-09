/**
 * Triggered by EventBridge when an object lands under `uploads/`.
 *
 * Reads the real recording time out of the MP4 container, matches the recording
 * against cached calendar events, and starts the Transcribe job.
 */
import { S3Client } from '@aws-sdk/client-s3';
import { StartTranscriptionCommand } from './transcribe-client';
import {
  getMeeting,
  keys,
  listCalendarEvents,
  updateMeeting,
} from '../lib/ddb';
import { readMp4Meta, s3ObjectSize, s3RangeReader } from '../lib/mp4meta';
import { decideMatch, recordingInterval } from '../lib/match';
import type { CalendarEventLike } from '../lib/match';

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
  // The presign path already created the record, so a repeat event (EventBridge
  // can deliver more than once) must not restart a running job.
  if (meeting.status !== 'PENDING_UPLOAD' && meeting.status !== 'FAILED') {
    console.log(`Meeting ${meetingId} already at ${meeting.status}; skipping`);
    return;
  }

  const uploadedAtMs = Date.now();

  // Recording time comes from the container, never from file metadata: on the
  // sample recording, mtime was four days later than the actual session.
  let mvhdUtc: string | undefined;
  let durationSec: number | undefined;
  try {
    const size = event.detail.object.size ?? (await s3ObjectSize(s3, DATA_BUCKET, key));
    const meta = await readMp4Meta(s3RangeReader(s3, DATA_BUCKET, key), size);
    mvhdUtc = meta.creationUtc;
    durationSec = meta.durationSec;
    console.log(`Container metadata: creation=${mvhdUtc} duration=${durationSec}`);
  } catch (err) {
    // A parse failure is recoverable — we fall back to upload time — so log and
    // continue rather than failing the whole ingest.
    console.warn(`Could not parse container metadata for ${key}: ${(err as Error).message}`);
  }

  const rec = recordingInterval({
    mvhdUtc,
    durationSec: durationSec ?? 0,
    userHintUtc: meeting.recStartUtc && meeting.timeSource === 'user' ? meeting.recStartUtc : undefined,
    uploadedAtMs,
  });

  // Match against a window around the recording rather than the whole calendar.
  const windowMs = 24 * 60 * 60 * 1000;
  const events = (await listCalendarEvents(
    meeting.owner,
    new Date(rec.startMs - windowMs).toISOString(),
    new Date(rec.endMs + windowMs).toISOString(),
  )) as CalendarEventLike[];

  const match = decideMatch(rec, events);
  const matchedEvent = match.calendarEventId
    ? events.find((e) => e.eventId === match.calendarEventId)
    : undefined;

  const attempt = (meeting.attempt ?? 0) + 1;
  // Job names must be unique per account, so a retry gets a fresh suffix.
  const jobName = `mtg_${meetingId}_${attempt}`;

  await updateMeeting(meetingId, {
    status: 'TRANSCRIBING',
    audioKey: key,
    recStartUtc: new Date(rec.startMs).toISOString(),
    recEndUtc: new Date(rec.endMs).toISOString(),
    durationSec: durationSec ?? 0,
    timeSource: rec.source,
    uploadedAtMs,
    matchStatus: match.status,
    matchScore: match.score,
    matchCandidates: match.candidates,
    matchNote: match.note,
    calendarEventId: match.calendarEventId,
    title: matchedEvent?.summary ?? meeting.title ?? meeting.originalFilename,
    jobName,
    attempt,
    failureReason: undefined,
    // GSI keys must be refreshed now that the true recording time is known.
    ...keys.gsi1(meeting.owner, new Date(rec.startMs).toISOString()),
    ...(match.calendarEventId
      ? keys.gsi2(meeting.owner, match.calendarEventId, meetingId)
      : {}),
  });

  await StartTranscriptionCommand({
    jobName,
    mediaUri: `s3://${DATA_BUCKET}/${key}`,
    outputBucket: DATA_BUCKET,
    outputKey: `raw-transcripts/${meetingId}.json`,
  });

  console.log(
    `Started ${jobName}; match=${match.status} event=${match.calendarEventId ?? '-'} ` +
      `timeSource=${rec.source}`,
  );
};
