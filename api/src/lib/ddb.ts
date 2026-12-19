/** DynamoDB single-table access. Key construction lives here so the shape of the table is defined once. */
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { personalTeam } from './teams';

export const TABLE = process.env.TABLE_NAME!;

export const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

/**
 * Pipeline stages, in the order the UI shows them.
 *
 * `REFINING` is the second-engine pass: a GPU worker re-transcribes the audio with
 * Qwen3-ASR while Transcribe's speaker turns are already in hand. It sits between
 * transcription and note generation because the note is written from both.
 */
export type MeetingStatus =
  | 'PENDING_UPLOAD'
  | 'UPLOADED'
  | 'TRANSCRIBING'
  | 'REFINING'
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
  /**
   * The meeting's primary team — where it was created and what the UI shows as
   * its home. Kept alongside `teams` because every existing record has it and
   * the calendar index needs one canonical partition for the meeting itself.
   */
  teamId: string;
  /**
   * Every team the meeting is visible to, including the primary. A meeting can
   * belong to more than one team: the same review often matters to two groups,
   * and duplicating it would split the notes.
   */
  teams?: string[];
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
  /**
   * Speaker-attributed turns from the GPU engine (NVIDIA Nemotron 3.5 ASR with
   * Nemotron 3 Diarization), when the worker produced them.
   *
   * When present these supply the transcript's speakers and times, with Transcribe
   * as the cross-check. Absent when the worker failed, was skipped, or has not
   * finished, which is why every reader treats it as optional.
   */
  gpuTurnsKey?: string;
  /**
   * Plain text from the previous GPU engine, Qwen3-ASR, which had no speakers.
   *
   * Only meetings processed before the switch to NVIDIA carry it. Still read, so
   * regenerating one of their notes keeps the Qwen-corrected transcript.
   */
  qwenTextKey?: string;
  /**
   * Speaker-attributed turns after the model reconciled both transcripts.
   *
   * Preferred over `dialogueKey` for display. Kept as a separate key so a bad
   * reconcile can be discarded without having lost the Transcribe original.
   */
  reconciledKey?: string;
  /**
   * Why the second engine produced nothing: the worker's exit status, or `timeout`
   * when the reaper gave up on it. Absent when it succeeded or was never asked
   * (server stopped). Surfaced to readers because a silent fallback once hid a
   * broken GPU for thirteen days.
   */
  refineFailure?: string;
  noteKey?: string;
  notePreview?: string;
  /**
   * Whether this meeting's facts are in the knowledge graph. Only meetings marked
   * DONE are read into a graph view; FAILED keeps the reason in `graphError`.
   */
  graphStatus?: 'DONE' | 'FAILED';
  graphError?: string;
  graphExtractedAt?: string;
  graphCounts?: Record<string, number>;
  /** Whether the meeting's to-dos were found (TaskExtractFn), and how many it has. */
  tasksStatus?: 'DONE' | 'FAILED';
  tasksError?: string;
  tasksExtractedAt?: string;
  taskCount?: number;
  /** When the meeting's passages were last written to the search index. */
  searchIndexedAt?: string;
  /** Passages stored per kind (title, note, transcript), so a delete can name them all. */
  searchCounts?: Partial<Record<'title' | 'note' | 'transcript', number>>;
  /** Set when a human edited the note, so regeneration can warn before discarding it. */
  noteEditedAt?: string;
  speakers?: string[];
  speakerMap?: Record<string, string>;
  /**
   * AWS side or customer side, per speaker label: the transcript puts customers on
   * the left and AWS on the right. Decided by the model with the note, unless
   * `speakerSidesEdited` — then a person chose, and a regenerated note keeps it.
   */
  speakerSides?: Record<string, 'aws' | 'customer' | 'unknown'>;
  speakerSidesEdited?: boolean;
  jobName?: string;
  attempt?: number;
  failureReason?: string;
  uploadedAtMs?: number;
  createdAt: string;
  updatedAt: string;
}

export const keys = {
  meeting: (meetingId: string) => ({ pk: `MEETING#${meetingId}`, sk: 'META' as const }),
  /**
   * A pointer that makes a meeting appear in another team's calendar.
   *
   * Sharing is modelled as one small item per extra team rather than by copying
   * the meeting, so there is still exactly one record to edit and no way for two
   * copies to drift apart.
   */
  share: (meetingId: string, teamId: string) => ({
    pk: `MEETING#${meetingId}`,
    sk: `SHARE#${teamId}`,
  }),
  /** Meetings for a team, sorted by start time — the calendar's range query. */
  gsi1: (teamId: string, startUtc: string) => ({
    gsi1pk: `TEAM#${teamId}`,
    gsi1sk: `START#${startUtc}`,
  }),
};

/** All teams a meeting is visible to, tolerating records written before `teams`. */
export function teamsOfMeeting(meeting: MeetingItem): string[] {
  const primary = meeting.teamId ?? personalTeam(meeting.owner);
  const all = meeting.teams?.length ? meeting.teams : [primary];
  return [...new Set([primary, ...all])];
}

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
 *
 * Only an existing meeting is updated. A pipeline step that finishes after the
 * meeting was deleted would otherwise bring it back as a partial record with no
 * team — invisible in every list, but still in the table. Returns false then.
 */
export async function updateMeeting(
  meetingId: string,
  patch: Partial<MeetingItem>,
): Promise<boolean> {
  const entries = Object.entries(patch);
  if (entries.length === 0) return true;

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

  try {
    await doc.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: keys.meeting(meetingId),
        UpdateExpression: expression,
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
    return true;
  } catch (err) {
    if (!(err instanceof ConditionalCheckFailedException)) throw err;
    console.warn(`Meeting ${meetingId} no longer exists; update skipped`);
    return false;
  }
}

/**
 * One team's calendar rows within a UTC range.
 *
 * Returns meetings owned by the team plus share pointers from other teams; the
 * caller resolves the pointers.
 */
async function listTeamRows(
  teamId: string,
  fromUtc: string,
  toUtc: string,
): Promise<Array<MeetingItem | { sk: string; meetingId: string }>> {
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
  return (res.Items ?? []) as Array<MeetingItem | { sk: string; meetingId: string }>;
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
  const perTeam = await Promise.all(teamIds.map((t) => listTeamRows(t, fromUtc, toUtc)));

  const meetings = new Map<string, MeetingItem>();
  const pointerIds = new Set<string>();

  for (const row of perTeam.flat()) {
    if (row.sk === 'META') {
      meetings.set((row as MeetingItem).meetingId, row as MeetingItem);
    } else {
      pointerIds.add(row.meetingId);
    }
  }

  // Fetch only pointers whose meeting was not already returned directly.
  const missing = [...pointerIds].filter((id) => !meetings.has(id));
  if (missing.length > 0) {
    const fetched = await Promise.all(missing.map((id) => getMeeting(id)));
    for (const m of fetched) {
      if (m) meetings.set(m.meetingId, m);
    }
  }

  return [...meetings.values()].sort((a, b) => a.startUtc.localeCompare(b.startUtc));
}

/**
 * The newest meetings across teams, newest first — "the latest N", not a window.
 *
 * `listMeetingsForTeams` serves the calendar: one page per team in start order,
 * which is right for two months but over a wide range drops the newest meetings
 * first, silently. An agent asking "what did we decide last week" needs the
 * opposite, so this reads each team newest-first, page after page, until it holds
 * one more row than asked for or the team runs out, then merges. `truncated` says
 * whether anything was left behind, so the caller can say so instead of implying
 * completeness.
 */
export async function listRecentMeetingsForTeams(
  teamIds: string[],
  opts: { fromUtc: string; toUtc: string; limit: number },
): Promise<{ meetings: MeetingItem[]; truncated: boolean }> {
  const perTeam = await Promise.all(
    teamIds.map(async (teamId) => {
      const rows: Array<MeetingItem | { sk: string; meetingId: string }> = [];
      let start: Record<string, unknown> | undefined;
      do {
        const res = await doc.send(
          new QueryCommand({
            TableName: TABLE,
            IndexName: 'gsi1',
            KeyConditionExpression: 'gsi1pk = :p AND gsi1sk BETWEEN :a AND :b',
            ExpressionAttributeValues: {
              ':p': `TEAM#${teamId}`,
              ':a': `START#${opts.fromUtc}`,
              ':b': `START#${opts.toUtc}`,
            },
            ScanIndexForward: false,
            Limit: opts.limit + 1 - rows.length,
            ExclusiveStartKey: start,
          }),
        );
        rows.push(...((res.Items ?? []) as typeof rows));
        start = res.LastEvaluatedKey;
      } while (start && rows.length <= opts.limit);
      return { rows, more: rows.length > opts.limit || Boolean(start) };
    }),
  );

  const meetings = new Map<string, MeetingItem>();
  const pointerIds = new Set<string>();
  for (const row of perTeam.flatMap((t) => t.rows)) {
    if (row.sk === 'META') meetings.set((row as MeetingItem).meetingId, row as MeetingItem);
    else pointerIds.add(row.meetingId);
  }
  const missing = [...pointerIds].filter((id) => !meetings.has(id));
  for (const m of await Promise.all(missing.map((id) => getMeeting(id)))) {
    if (m) meetings.set(m.meetingId, m);
  }

  const newest = [...meetings.values()].sort((a, b) => b.startUtc.localeCompare(a.startUtc));
  return {
    meetings: newest.slice(0, opts.limit),
    truncated: newest.length > opts.limit || perTeam.some((t) => t.more),
  };
}

/**
 * Rewrites which teams a meeting is shared with.
 *
 * The primary team lives on the meeting itself; every other team gets a pointer
 * item. Pointers for removed teams are deleted, so revoking access is immediate.
 */
export async function setMeetingTeams(
  meeting: MeetingItem,
  teams: string[],
): Promise<string[]> {
  const unique = [...new Set(teams)].filter(Boolean);
  if (unique.length === 0) throw new Error('A meeting must belong to at least one team');

  // The first entry stays the primary, so the meeting keeps one canonical home.
  const primary = unique[0]!;
  const existing = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
      ExpressionAttributeValues: { ':p': `MEETING#${meeting.meetingId}`, ':s': 'SHARE#' },
    }),
  );

  const had = new Set(
    ((existing.Items ?? []) as Array<{ sk: string }>).map((i) => i.sk.slice('SHARE#'.length)),
  );
  const want = new Set(unique.slice(1));

  for (const teamId of want) {
    if (had.has(teamId)) continue;
    await doc.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          ...keys.share(meeting.meetingId, teamId),
          ...keys.gsi1(teamId, meeting.startUtc),
          meetingId: meeting.meetingId,
          updatedAt: new Date().toISOString(),
        },
      }),
    );
  }
  for (const teamId of had) {
    if (!want.has(teamId)) {
      await doc.send(
        new DeleteCommand({ TableName: TABLE, Key: keys.share(meeting.meetingId, teamId) }),
      );
    }
  }

  await updateMeeting(meeting.meetingId, {
    teamId: primary,
    teams: unique,
    ...keys.gsi1(primary, meeting.startUtc),
  });

  return unique;
}

/** Share pointers must follow the meeting when its start time changes. */
export async function reindexShares(meeting: MeetingItem, startUtc: string): Promise<void> {
  const res = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
      ExpressionAttributeValues: { ':p': `MEETING#${meeting.meetingId}`, ':s': 'SHARE#' },
    }),
  );
  for (const item of (res.Items ?? []) as Array<{ sk: string }>) {
    const teamId = item.sk.slice('SHARE#'.length);
    await doc.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          ...keys.share(meeting.meetingId, teamId),
          ...keys.gsi1(teamId, startUtc),
          meetingId: meeting.meetingId,
          updatedAt: new Date().toISOString(),
        },
      }),
    );
  }
}

/** Removes a meeting's share pointers, used when the meeting itself is deleted. */
export async function deleteShares(meetingId: string): Promise<void> {
  const res = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
      ExpressionAttributeValues: { ':p': `MEETING#${meetingId}`, ':s': 'SHARE#' },
    }),
  );
  for (const item of (res.Items ?? []) as Array<{ sk: string }>) {
    await doc.send(new DeleteCommand({ TableName: TABLE, Key: { pk: `MEETING#${meetingId}`, sk: item.sk } }));
  }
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
  // Share pointers share the index; only real meetings have work to reconcile.
  return ((res.Items ?? []) as MeetingItem[]).filter((i) => i.sk === 'META');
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

/**
 * Which meeting a browser recording became.
 *
 * The same recording was uploaded twice eight times between September and
 * December: while the recording tab was still uploading, the pending list in that
 * tab and in every other tab offered the same recording with an upload button,
 * and pressing it made a second meeting from identical audio. The page no longer
 * offers it, but tabs still running an older build do, so the server refuses too.
 *
 * A recording is identified by its owner, its start instant — taken from the
 * recorder's clock, to the millisecond — and its length. The length is part of the
 * key on purpose: an older build could upload a recording while it was still
 * running, and that partial copy must not stand in for the finished one, or the
 * finished one would be refused and its local copy discarded.
 */
export interface RecordingClaim {
  meetingId: string;
  /** Where the audio goes, so a concurrent request can be pointed at the same object. */
  audioKey: string;
  createdAt: string;
}

const RECORDING_CLAIM_TTL_DAYS = 30;

function recordingClaimKey(owner: string, startUtc: string, durationSec: number) {
  // Fixed precision: the browser reports seconds as a float, and its two upload
  // paths read the same stored number, so this only guards against formatting.
  return { pk: `RECORDING#${owner}#${startUtc}#${durationSec.toFixed(3)}`, sk: 'META' as const };
}

/**
 * Records that this recording is becoming `claim.meetingId`. Returns undefined when
 * the claim was taken, or the earlier claim when the recording was already claimed.
 */
export async function claimRecording(
  owner: string,
  startUtc: string,
  durationSec: number,
  claim: RecordingClaim,
): Promise<RecordingClaim | undefined> {
  const key = recordingClaimKey(owner, startUtc, durationSec);
  const ttl = Math.floor(Date.now() / 1000) + RECORDING_CLAIM_TTL_DAYS * 86_400;
  try {
    await doc.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...key, ...claim, ttl },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    return undefined;
  } catch (err) {
    if (!(err instanceof ConditionalCheckFailedException)) throw err;
  }
  const res = await doc.send(new GetCommand({ TableName: TABLE, Key: key, ConsistentRead: true }));
  return res.Item as RecordingClaim | undefined;
}

/** Points the recording at a new meeting, once the meeting it became was deleted. */
export async function reclaimRecording(
  owner: string,
  startUtc: string,
  durationSec: number,
  claim: RecordingClaim,
): Promise<void> {
  const ttl = Math.floor(Date.now() / 1000) + RECORDING_CLAIM_TTL_DAYS * 86_400;
  await doc.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...recordingClaimKey(owner, startUtc, durationSec), ...claim, ttl },
    }),
  );
}

/**
 * One user's display settings. Nothing in here affects what anyone may read: a
 * colour for a team the user is not in reveals nothing and grants nothing.
 */
export interface Preferences {
  /** Scope id (a team id, or `personal` for 나만 보기) → `#rrggbb`. */
  scopeColors: Record<string, string>;
}

const preferencesKey = (sub: string) => ({ pk: `USER#${sub}`, sk: 'PREFS' as const });

export async function getPreferences(sub: string): Promise<Preferences> {
  const res = await doc.send(new GetCommand({ TableName: TABLE, Key: preferencesKey(sub) }));
  return { scopeColors: (res.Item?.scopeColors as Record<string, string> | undefined) ?? {} };
}

export async function putPreferences(sub: string, prefs: Preferences): Promise<void> {
  await doc.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...preferencesKey(sub), ...prefs, updatedAt: new Date().toISOString() },
    }),
  );
}

/**
 * Whether a team id has ever been in use.
 *
 * Deleting a team's Cognito group leaves its meetings and share pointers indexed
 * under its id, so re-creating the name would give the new team — and whoever made
 * it — everything the old one held. The team registry and the calendar index are
 * both checked: either one is enough to say the name has a past.
 */
export async function teamNameUsed(teamId: string): Promise<boolean> {
  const registered = await doc.send(
    new GetCommand({ TableName: TABLE, Key: { pk: 'TEAMS', sk: `TEAM#${teamId}` } }),
  );
  if (registered.Item) return true;
  const indexed = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: 'gsi1',
      KeyConditionExpression: 'gsi1pk = :p',
      ExpressionAttributeValues: { ':p': `TEAM#${teamId}` },
      Limit: 1,
    }),
  );
  return (indexed.Items?.length ?? 0) > 0;
}
