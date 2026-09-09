/** DynamoDB single-table access. Key construction lives here so the shape of the table is defined once. */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';

export const TABLE = process.env.TABLE_NAME!;

export const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

export type MeetingStatus =
  | 'PENDING_UPLOAD'
  | 'UPLOADED'
  | 'TRANSCRIBING'
  | 'SUMMARIZING'
  | 'DONE'
  | 'FAILED';

/** How the meeting's start time was determined, surfaced so a guess reads as a guess. */
export type TimeSource = 'user' | 'recorder' | 'mvhd' | 'upload';

/**
 * A meeting is the calendar entry. There is no external calendar to reconcile
 * against: the recording's own time places it on the grid, and the title comes
 * from the generated note.
 */
export interface MeetingItem {
  pk: string;
  sk: 'META';
  gsi1pk: string;
  gsi1sk: string;
  meetingId: string;
  owner: string;
  status: MeetingStatus;
  /** Generated from the note; falls back to the filename until then. */
  title?: string;
  /** Set by the user; never overwritten by generation. */
  titleOverride?: string;
  originalFilename?: string;
  startUtc: string;
  endUtc?: string;
  durationSec?: number;
  timeSource?: TimeSource;
  /** Free-text attendee list, used to put names to speaker labels. */
  attendees?: string[];
  notes?: string;
  audioKey?: string;
  /** Transcribe MediaFormat, derived from the upload's content type. */
  mediaFormat?: string;
  rawTranscriptKey?: string;
  dialogueKey?: string;
  dialogueTextKey?: string;
  noteKey?: string;
  notePreview?: string;
  speakers?: string[];
  speakerMap?: Record<string, string>;
  jobName?: string;
  attempt?: number;
  failureReason?: string;
  uploadedAtMs?: number;
  createdAt: string;
  updatedAt: string;
}

export const keys = {
  meeting: (meetingId: string) => ({ pk: `MEETING#${meetingId}`, sk: 'META' as const }),
  /** Meetings for an owner, sorted by start time — the calendar's range query. */
  gsi1: (owner: string, startUtc: string) => ({
    gsi1pk: `OWNER#${owner}`,
    gsi1sk: `START#${startUtc}`,
  }),
};

export async function getMeeting(meetingId: string): Promise<MeetingItem | undefined> {
  const res = await doc.send(new GetCommand({ TableName: TABLE, Key: keys.meeting(meetingId) }));
  return res.Item as MeetingItem | undefined;
}

export async function putMeeting(item: MeetingItem): Promise<void> {
  await doc.send(new PutCommand({ TableName: TABLE, Item: item }));
}

export async function deleteMeeting(meetingId: string): Promise<void> {
  await doc.send(new DeleteCommand({ TableName: TABLE, Key: keys.meeting(meetingId) }));
}

/**
 * Applies a partial update.
 *
 * Passing `undefined` for a field REMOVEs it. Filtering those out instead would
 * leave stale values behind — a note that succeeded on retry would keep showing
 * the previous attempt's `failureReason`.
 */
export async function updateMeeting(
  meetingId: string,
  patch: Partial<MeetingItem>,
): Promise<void> {
  const entries = Object.entries(patch);
  if (entries.length === 0) return;

  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const sets: string[] = [];
  const removes: string[] = [];

  for (const [i, [k, v]] of entries.entries()) {
    names[`#f${i}`] = k;
    if (v === undefined) {
      removes.push(`#f${i}`);
    } else {
      values[`:v${i}`] = v;
      sets.push(`#f${i} = :v${i}`);
    }
  }
  names['#updatedAt'] = 'updatedAt';
  values[':updatedAt'] = new Date().toISOString();
  sets.push('#updatedAt = :updatedAt');

  const expression = [
    `SET ${sets.join(', ')}`,
    removes.length ? `REMOVE ${removes.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join(' ');

  await doc.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: keys.meeting(meetingId),
      UpdateExpression: expression,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    }),
  );
}

/** Meetings starting within a UTC range, earliest first (calendar reading order). */
export async function listMeetings(
  owner: string,
  fromUtc: string,
  toUtc: string,
): Promise<MeetingItem[]> {
  const res = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: 'gsi1',
      KeyConditionExpression: 'gsi1pk = :p AND gsi1sk BETWEEN :a AND :b',
      ExpressionAttributeValues: {
        ':p': `OWNER#${owner}`,
        ':a': `START#${fromUtc}`,
        ':b': `START#${toUtc}`,
      },
      ScanIndexForward: true,
    }),
  );
  return (res.Items ?? []) as MeetingItem[];
}

/** Every meeting for an owner — used by the reaper. */
export async function listAllMeetings(owner: string): Promise<MeetingItem[]> {
  const res = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: 'gsi1',
      KeyConditionExpression: 'gsi1pk = :p',
      ExpressionAttributeValues: { ':p': `OWNER#${owner}` },
      ScanIndexForward: false,
    }),
  );
  return (res.Items ?? []) as MeetingItem[];
}

/**
 * Records which owners the scheduled reaper should process.
 *
 * The reaper runs with no caller, so it needs to discover owners somehow. A
 * Cognito `sub` is not known until a user exists, so passing it as an
 * environment variable would force a second deploy.
 */
export async function registerOwner(owner: string): Promise<void> {
  await doc.send(
    new PutCommand({
      TableName: TABLE,
      Item: { pk: 'OWNERS', sk: `OWNER#${owner}`, owner, updatedAt: new Date().toISOString() },
    }),
  );
}

export async function listOwners(): Promise<string[]> {
  const res = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p',
      ExpressionAttributeValues: { ':p': 'OWNERS' },
    }),
  );
  return ((res.Items ?? []) as Array<{ owner: string }>).map((i) => i.owner);
}
