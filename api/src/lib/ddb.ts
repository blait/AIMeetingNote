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

export interface MeetingItem {
  pk: string;
  sk: 'META';
  gsi1pk: string;
  gsi1sk: string;
  gsi2pk?: string;
  gsi2sk?: string;
  meetingId: string;
  owner: string;
  status: MeetingStatus;
  matchStatus?: 'MATCHED' | 'AMBIGUOUS' | 'UNMATCHED';
  matchScore?: number;
  matchCandidates?: unknown[];
  matchNote?: string;
  calendarEventId?: string;
  title?: string;
  originalFilename?: string;
  recStartUtc?: string;
  recEndUtc?: string;
  durationSec?: number;
  timeSource?: string;
  audioKey?: string;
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

export interface CalendarEventItem {
  pk: string;
  sk: string;
  eventId: string;
  summary?: string;
  startUtc?: string;
  endUtc?: string;
  isAllDay?: boolean;
  attendees?: string[];
  organizer?: string;
  htmlLink?: string;
  location?: string;
  googleStatus?: string;
  updatedAt: string;
}

export const keys = {
  meeting: (meetingId: string) => ({ pk: `MEETING#${meetingId}`, sk: 'META' as const }),
  calendarEvent: (owner: string, startUtc: string, eventId: string) => ({
    pk: `CAL#${owner}`,
    sk: `EVENT#${startUtc}#${eventId}`,
  }),
  syncState: (owner: string) => ({ pk: `CAL#${owner}`, sk: 'SYNC#primary' }),
  googleLink: (owner: string) => ({ pk: `USER#${owner}`, sk: 'GOOGLE' }),
  oauthState: (state: string) => ({ pk: `OAUTH#${state}`, sk: 'STATE' }),
  gsi1: (owner: string, startUtc: string) => ({
    gsi1pk: `OWNER#${owner}`,
    gsi1sk: `START#${startUtc}`,
  }),
  gsi2: (owner: string, calendarEventId: string, meetingId: string) => ({
    gsi2pk: `OWNER#${owner}#EVENT#${calendarEventId}`,
    gsi2sk: `MEETING#${meetingId}`,
  }),
};

export async function getMeeting(meetingId: string): Promise<MeetingItem | undefined> {
  const res = await doc.send(new GetCommand({ TableName: TABLE, Key: keys.meeting(meetingId) }));
  return res.Item as MeetingItem | undefined;
}

export async function putMeeting(item: MeetingItem): Promise<void> {
  await doc.send(new PutCommand({ TableName: TABLE, Item: item }));
}

/**
 * Applies a partial update. Attribute names are aliased because several fields
 * (`status`, `attempt`) collide with DynamoDB reserved words.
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

/** Meetings whose recording starts within a UTC range, newest first. */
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
      ScanIndexForward: false,
    }),
  );
  return (res.Items ?? []) as MeetingItem[];
}

/** Every meeting for an owner — used by the reaper and the unmatched tray. */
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

export async function meetingsForEvent(
  owner: string,
  calendarEventId: string,
): Promise<MeetingItem[]> {
  const res = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: 'gsi2',
      KeyConditionExpression: 'gsi2pk = :p',
      ExpressionAttributeValues: { ':p': `OWNER#${owner}#EVENT#${calendarEventId}` },
    }),
  );
  return (res.Items ?? []) as MeetingItem[];
}

/**
 * Calendar events in a UTC range. The sort key begins with the UTC start, so a
 * month is a direct range query with no secondary index.
 */
export async function listCalendarEvents(
  owner: string,
  fromUtc: string,
  toUtc: string,
): Promise<CalendarEventItem[]> {
  const res = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p AND sk BETWEEN :a AND :b',
      ExpressionAttributeValues: {
        ':p': `CAL#${owner}`,
        ':a': `EVENT#${fromUtc}`,
        ':b': `EVENT#${toUtc}#￿`,
      },
    }),
  );
  return (res.Items ?? []) as CalendarEventItem[];
}

export async function allCalendarEvents(owner: string): Promise<CalendarEventItem[]> {
  const res = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
      ExpressionAttributeValues: { ':p': `CAL#${owner}`, ':s': 'EVENT#' },
    }),
  );
  return (res.Items ?? []) as CalendarEventItem[];
}

export async function getSyncState(
  owner: string,
): Promise<{ syncToken?: string; lastFullSyncUtc?: string } | undefined> {
  const res = await doc.send(new GetCommand({ TableName: TABLE, Key: keys.syncState(owner) }));
  return res.Item as { syncToken?: string; lastFullSyncUtc?: string } | undefined;
}

export async function putSyncState(
  owner: string,
  state: { syncToken?: string; lastFullSyncUtc?: string },
): Promise<void> {
  await doc.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...keys.syncState(owner), ...state, updatedAt: new Date().toISOString() },
    }),
  );
}

export interface GoogleLink {
  owner: string;
  email?: string;
  status: 'CONNECTED' | 'NEEDS_RECONNECT';
  connectedAt?: string;
}

export async function getGoogleLink(owner: string): Promise<GoogleLink | undefined> {
  const res = await doc.send(new GetCommand({ TableName: TABLE, Key: keys.googleLink(owner) }));
  return res.Item as GoogleLink | undefined;
}

export async function putGoogleLink(link: GoogleLink): Promise<void> {
  await doc.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...keys.googleLink(link.owner), ...link, updatedAt: new Date().toISOString() },
    }),
  );
}

/**
 * Records which owners the scheduled jobs should process.
 *
 * The scheduled sync and reaper run with no caller, so they need to discover
 * owners somehow. A Cognito `sub` is not known until a user exists, so passing
 * it as an environment variable would force a second deploy — this registry is
 * written on first Google connect instead.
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

/**
 * Stores a one-time OAuth `state`. This is both the CSRF defence and how the
 * unauthenticated callback learns which user to attach the token to.
 */
export async function putOauthState(state: string, owner: string): Promise<void> {
  await doc.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...keys.oauthState(state),
        owner,
        ttl: Math.floor(Date.now() / 1000) + 600,
      },
    }),
  );
}

/** Consumes a `state` exactly once; a replayed value returns undefined. */
export async function consumeOauthState(state: string): Promise<string | undefined> {
  const res = await doc.send(
    new DeleteCommand({
      TableName: TABLE,
      Key: keys.oauthState(state),
      ReturnValues: 'ALL_OLD',
    }),
  );
  const item = res.Attributes as { owner?: string; ttl?: number } | undefined;
  if (!item?.owner) return undefined;
  // DynamoDB TTL deletion lags by up to 48h, so check expiry explicitly.
  if (item.ttl && item.ttl < Math.floor(Date.now() / 1000)) return undefined;
  return item.owner;
}

export async function deleteCalendarEvent(
  owner: string,
  startUtc: string,
  eventId: string,
): Promise<void> {
  await doc.send(
    new DeleteCommand({ TableName: TABLE, Key: keys.calendarEvent(owner, startUtc, eventId) }),
  );
}

export async function putCalendarEvent(item: CalendarEventItem): Promise<void> {
  await doc.send(new PutCommand({ TableName: TABLE, Item: item }));
}
