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
 *
 * Meetings belong to a team, not a user, so colleagues see the same calendar.
 * `owner` is kept for attribution ("who uploaded this") but grants nothing on
 * its own — visibility follows `teamId`.
 */
export interface MeetingItem {
  pk: string;
  sk: 'META';
  gsi1pk: string;
  gsi1sk: string;
  meetingId: string;
  /** Which team's calendar this appears on. */
  teamId: string;
  /** The `sub` of whoever uploaded it, for display only. */
  owner: string;
  ownerEmail?: string;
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
  /** Set when a human edited the note, so regeneration can warn before discarding it. */
  noteEditedAt?: string;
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
  /** Meetings for a team, sorted by start time — the calendar's range query. */
  gsi1: (teamId: string, startUtc: string) => ({
    gsi1pk: `TEAM#${teamId}`,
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

/** One team's meetings within a UTC range, earliest first. */
async function listTeamMeetings(
  teamId: string,
  fromUtc: string,
  toUtc: string,
): Promise<MeetingItem[]> {
  const res = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: 'gsi1',
      KeyConditionExpression: 'gsi1pk = :p AND gsi1sk BETWEEN :a AND :b',
      ExpressionAttributeValues: {
        ':p': `TEAM#${teamId}`,
        ':a': `START#${fromUtc}`,
        ':b': `START#${toUtc}`,
      },
      ScanIndexForward: true,
    }),
  );
  return (res.Items ?? []) as MeetingItem[];
}

/**
 * The calendar view: every team the caller belongs to, merged in start order.
 *
 * Teams are queried in parallel and merged here rather than scanned, so the read
 * cost stays proportional to what is actually shown.
 */
export async function listMeetingsForTeams(
  teamIds: string[],
  fromUtc: string,
  toUtc: string,
): Promise<MeetingItem[]> {
  const perTeam = await Promise.all(
    teamIds.map((teamId) => listTeamMeetings(teamId, fromUtc, toUtc)),
  );
  return perTeam.flat().sort((a, b) => a.startUtc.localeCompare(b.startUtc));
}

/** Every meeting for a team — used by the reaper. */
export async function listAllMeetings(teamId: string): Promise<MeetingItem[]> {
  const res = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: 'gsi1',
      KeyConditionExpression: 'gsi1pk = :p',
      ExpressionAttributeValues: { ':p': `TEAM#${teamId}` },
      ScanIndexForward: false,
    }),
  );
  return (res.Items ?? []) as MeetingItem[];
}

/**
 * Records which teams the scheduled reaper should sweep.
 *
 * The reaper runs with no caller, so it needs to discover teams somehow. Team
 * ids are not known until users exist, so an environment variable would force a
 * redeploy every time a team is added.
 */
export async function registerTeam(teamId: string): Promise<void> {
  await doc.send(
    new PutCommand({
      TableName: TABLE,
      Item: { pk: 'TEAMS', sk: `TEAM#${teamId}`, teamId, updatedAt: new Date().toISOString() },
    }),
  );
}

export async function listTeams(): Promise<string[]> {
  const res = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p',
      ExpressionAttributeValues: { ':p': 'TEAMS' },
    }),
  );
  return ((res.Items ?? []) as Array<{ teamId: string }>).map((i) => i.teamId);
}
