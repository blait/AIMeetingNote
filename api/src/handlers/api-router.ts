/**
 * The single HTTP entry point, reached only through CloudFront `/api/*`.
 *
 * The function URL itself is AWS_IAM, so a direct call returns 403; CloudFront
 * OAC signs the request. Application-level auth is the Cognito ID token in
 * `X-Id-Token` (see lib/auth.ts for why not `Authorization`).
 *
 * No CORS headers here on purpose: the SPA is served from the same CloudFront
 * domain, so these are same-origin requests.
 */
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { randomUUID } from 'node:crypto';
import { ulid } from 'ulid';
import { authenticate, Unauthorized } from '../lib/auth';
import type { Caller } from '../lib/auth';
import {
  allCalendarEvents,
  consumeOauthState,
  getGoogleLink,
  getMeeting,
  keys,
  listCalendarEvents,
  listMeetings,
  putGoogleLink,
  putMeeting,
  putOauthState,
  registerOwner,
  updateMeeting,
} from '../lib/ddb';
import type { MeetingItem } from '../lib/ddb';
import { renderDialogue } from '../lib/diarize';
import type { DialogueTurn } from '../lib/diarize';
import {
  accessTokenFromRefresh,
  buildAuthUrl,
  exchangeCode,
  NeedsReconnect,
  primaryCalendarEmail,
  readSecret,
  writeRefreshToken,
} from '../lib/google';
import { DATA_BUCKET, getJson, getText, putText, s3 } from '../lib/s3io';
import { runtimeConfig } from '../lib/runtime-config';

const lambda = new LambdaClient({});
const CALENDAR_SYNC_FN = process.env.CALENDAR_SYNC_FUNCTION_NAME!;
const SUMMARIZE_FN = process.env.SUMMARIZE_FUNCTION_NAME!;

/**
 * Presigned URLs are only valid while the signing role's credentials last, so a
 * long expiry breaks silently. 15 minutes is comfortably inside that.
 */
const PRESIGN_EXPIRY_SEC = 900;

interface FunctionUrlEvent {
  requestContext: { http: { method: string; path: string } };
  headers: Record<string, string | undefined>;
  rawPath?: string;
  rawQueryString?: string;
  queryStringParameters?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
}

interface Reply {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

const json = (statusCode: number, value: unknown): Reply => ({
  statusCode,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  body: JSON.stringify(value),
});

const text = (statusCode: number, body: string, contentType: string): Reply => ({
  statusCode,
  headers: { 'Content-Type': contentType, 'Cache-Control': 'no-store' },
  body,
});

const redirect = (location: string): Reply => ({
  statusCode: 302,
  headers: { Location: location, 'Cache-Control': 'no-store' },
  body: '',
});

/** Makes an upload key safe: the sample file is literally `New Recording 4.m4a`. */
export function slugifyFilename(name: string): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : 'm4a';
  const slug =
    stem
      .normalize('NFKD')
      .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase()
      .slice(0, 60) || 'recording';
  return `${slug}.${ext.replace(/[^a-z0-9]/g, '') || 'm4a'}`;
}

function parseBody<T>(event: FunctionUrlEvent): T {
  if (!event.body) return {} as T;
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf-8')
    : event.body;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new BadRequest('Body is not valid JSON');
  }
}

class BadRequest extends Error {}
class NotFound extends Error {}

export const handler = async (event: FunctionUrlEvent): Promise<Reply> => {
  const method = event.requestContext.http.method;
  // Strip the /api prefix that CloudFront forwards verbatim.
  const path = (event.rawPath ?? event.requestContext.http.path).replace(/^\/api/, '') || '/';
  const query = event.queryStringParameters ?? {};

  try {
    // The OAuth callback is a top-level browser navigation from Google, so it
    // cannot carry our auth header. It is secured by the one-time `state`.
    if (method === 'GET' && path === '/google/oauth2/callback') {
      return await googleCallback(query);
    }

    const caller = await authenticate(event.headers);

    if (method === 'GET' && path === '/meetings') return await listMeetingsRoute(caller, query);
    if (method === 'GET' && path === '/calendar') return await calendarRoute(caller, query);
    if (method === 'POST' && path === '/calendar/sync') return await syncNow(caller);
    if (method === 'POST' && path === '/uploads') return await createUpload(caller, event);
    if (method === 'GET' && path === '/google/status') return await googleStatus(caller);
    if (method === 'GET' && path === '/google/oauth2/start') return await googleStart(caller);

    const meetingMatch = /^\/meetings\/([^/]+)(\/[^/]+)?$/.exec(path);
    if (meetingMatch) {
      const meetingId = decodeURIComponent(meetingMatch[1]!);
      const sub = meetingMatch[2];
      const meeting = await requireOwnedMeeting(caller, meetingId);

      if (method === 'GET' && !sub) return json(200, meeting);
      if (method === 'GET' && sub === '/transcript') return await transcriptRoute(meeting);
      if (method === 'GET' && sub === '/note') return await noteRoute(meeting);
      if (method === 'POST' && sub === '/attach') return await attachRoute(caller, meeting, event);
      if (method === 'POST' && sub === '/speakers') return await speakersRoute(meeting, event);
      if (method === 'POST' && sub === '/regenerate-note') return await regenerateRoute(meeting);
    }

    return json(404, { message: `No route for ${method} ${path}` });
  } catch (err) {
    if (err instanceof Unauthorized) return json(401, { message: err.message });
    if (err instanceof BadRequest) return json(400, { message: err.message });
    if (err instanceof NotFound) return json(404, { message: err.message });
    console.error('Unhandled error', err);
    return json(500, { message: 'Internal error' });
  }
};

/** Ownership check on every meeting route, so ids are not a capability. */
async function requireOwnedMeeting(caller: Caller, meetingId: string): Promise<MeetingItem> {
  const meeting = await getMeeting(meetingId);
  if (!meeting || meeting.owner !== caller.sub) throw new NotFound('Meeting not found');
  return meeting;
}

function rangeFromQuery(query: Record<string, string | undefined>): { from: string; to: string } {
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  const from = query.from ?? new Date(now - 60 * dayMs).toISOString();
  const to = query.to ?? new Date(now + 60 * dayMs).toISOString();
  if (!Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to))) {
    throw new BadRequest('from/to must be ISO-8601 instants');
  }
  return { from, to };
}

async function listMeetingsRoute(
  caller: Caller,
  query: Record<string, string | undefined>,
): Promise<Reply> {
  const { from, to } = rangeFromQuery(query);
  const meetings = await listMeetings(caller.sub, from, to);
  return json(200, { meetings });
}

/** Calendar events for a range, each with any recordings attached to it. */
async function calendarRoute(
  caller: Caller,
  query: Record<string, string | undefined>,
): Promise<Reply> {
  const { from, to } = rangeFromQuery(query);
  const [events, meetings] = await Promise.all([
    listCalendarEvents(caller.sub, from, to),
    listMeetings(caller.sub, from, to),
  ]);

  const byEvent = new Map<string, MeetingItem[]>();
  for (const m of meetings) {
    if (!m.calendarEventId) continue;
    const list = byEvent.get(m.calendarEventId) ?? [];
    list.push(m);
    byEvent.set(m.calendarEventId, list);
  }

  return json(200, {
    events: events.map((e) => ({ ...e, meetings: byEvent.get(e.eventId) ?? [] })),
    // Recordings with no home yet, for the unmatched tray.
    unmatched: meetings.filter((m) => !m.calendarEventId),
  });
}

async function syncNow(caller: Caller): Promise<Reply> {
  await lambda.send(
    new InvokeCommand({
      FunctionName: CALENDAR_SYNC_FN,
      InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify({ owner: caller.sub })),
    }),
  );
  return json(202, { message: 'Sync started' });
}

/**
 * Creates the meeting record and returns a presigned PUT.
 *
 * The Content-Type is echoed back exactly: browsers report `.m4a` as
 * `audio/x-m4a`, `audio/mp4`, or nothing at all, and any mismatch between the
 * signature and the upload fails with SignatureDoesNotMatch.
 */
async function createUpload(caller: Caller, event: FunctionUrlEvent): Promise<Reply> {
  const body = parseBody<{ filename?: string; contentType?: string; recordedAtHint?: string }>(event);
  if (!body.filename) throw new BadRequest('filename is required');

  const contentType = body.contentType?.trim() || 'application/octet-stream';
  const meetingId = ulid();
  const key = `uploads/${meetingId}/${slugifyFilename(body.filename)}`;
  const nowIso = new Date().toISOString();

  let hintUtc: string | undefined;
  if (body.recordedAtHint) {
    const ms = Date.parse(body.recordedAtHint);
    if (!Number.isFinite(ms)) throw new BadRequest('recordedAtHint must be ISO-8601');
    hintUtc = new Date(ms).toISOString();
  }

  const item: MeetingItem = {
    ...keys.meeting(meetingId),
    // Sorted by recording time; a placeholder until ingest reads the container.
    ...keys.gsi1(caller.sub, hintUtc ?? nowIso),
    meetingId,
    owner: caller.sub,
    status: 'PENDING_UPLOAD',
    originalFilename: body.filename,
    title: body.filename,
    audioKey: key,
    ...(hintUtc ? { recStartUtc: hintUtc, timeSource: 'user' } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  await putMeeting(item);
  // Makes this owner visible to the scheduled reaper even if Google is never connected.
  await registerOwner(caller.sub);

  const url = await getSignedUrl(
    s3,
    new PutObjectCommand({ Bucket: DATA_BUCKET, Key: key, ContentType: contentType }),
    { expiresIn: PRESIGN_EXPIRY_SEC },
  );

  return json(201, { meetingId, key, url, contentType, expiresIn: PRESIGN_EXPIRY_SEC });
}

async function transcriptRoute(meeting: MeetingItem): Promise<Reply> {
  if (!meeting.dialogueTextKey) throw new NotFound('Transcript not ready');
  return text(200, await getText(meeting.dialogueTextKey), 'text/plain; charset=utf-8');
}

async function noteRoute(meeting: MeetingItem): Promise<Reply> {
  if (!meeting.noteKey) throw new NotFound('Note not ready');
  return text(200, await getText(meeting.noteKey), 'text/markdown; charset=utf-8');
}

/** Manual mapping, for when auto-matching found nothing or was ambiguous. */
async function attachRoute(
  caller: Caller,
  meeting: MeetingItem,
  event: FunctionUrlEvent,
): Promise<Reply> {
  const body = parseBody<{ calendarEventId?: string }>(event);
  if (!body.calendarEventId) throw new BadRequest('calendarEventId is required');

  const events = await allCalendarEvents(caller.sub);
  const target = events.find((e) => e.eventId === body.calendarEventId);
  if (!target) throw new NotFound('Calendar event not found');

  await updateMeeting(meeting.meetingId, {
    calendarEventId: target.eventId,
    title: target.summary ?? meeting.title,
    matchStatus: 'MATCHED',
    matchNote: 'manual',
    ...keys.gsi2(caller.sub, target.eventId, meeting.meetingId),
  });
  return json(200, { message: 'Attached', calendarEventId: target.eventId });
}

/** Renames speakers and re-renders the dialogue with the new labels. */
async function speakersRoute(meeting: MeetingItem, event: FunctionUrlEvent): Promise<Reply> {
  const map = parseBody<Record<string, string>>(event);
  const clean: Record<string, string> = {};
  for (const [label, name] of Object.entries(map)) {
    if (typeof name === 'string' && name.trim()) clean[label] = name.trim().slice(0, 60);
  }

  await updateMeeting(meeting.meetingId, { speakerMap: clean });

  if (meeting.dialogueKey && meeting.dialogueTextKey) {
    const { turns } = await getJson<{ turns: DialogueTurn[] }>(meeting.dialogueKey);
    await putText(meeting.dialogueTextKey, renderDialogue(turns, clean));
  }

  return json(200, { message: 'Speakers updated', speakerMap: clean });
}

async function regenerateRoute(meeting: MeetingItem): Promise<Reply> {
  if (!meeting.dialogueKey) throw new BadRequest('No transcript to summarize yet');
  await updateMeeting(meeting.meetingId, { status: 'SUMMARIZING', failureReason: undefined });
  await lambda.send(
    new InvokeCommand({
      FunctionName: SUMMARIZE_FN,
      InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify({ meetingId: meeting.meetingId })),
    }),
  );
  return json(202, { message: 'Regenerating note' });
}

async function siteOrigin(): Promise<string> {
  return (await runtimeConfig()).siteOrigin;
}

async function callbackUri(): Promise<string> {
  return `${await siteOrigin()}/api/google/oauth2/callback`;
}

async function googleStatus(caller: Caller): Promise<Reply> {
  const link = await getGoogleLink(caller.sub);
  if (!link) return json(200, { status: 'DISCONNECTED' });

  // Probe the token so the UI reflects reality rather than a stale flag.
  if (link.status === 'CONNECTED') {
    try {
      const secret = await readSecret();
      await accessTokenFromRefresh(secret);
    } catch (err) {
      if (err instanceof NeedsReconnect) {
        await putGoogleLink({ ...link, owner: caller.sub, status: 'NEEDS_RECONNECT' });
        return json(200, { status: 'NEEDS_RECONNECT', email: link.email });
      }
    }
  }
  return json(200, { status: link.status, email: link.email });
}

/**
 * Starts consent. This route is authenticated, which is what makes the `state`
 * meaningful: it records who is connecting so the unauthenticated callback can
 * attach the token to the right user.
 */
async function googleStart(caller: Caller): Promise<Reply> {
  const secret = await readSecret();
  const state = randomUUID();
  await putOauthState(state, caller.sub);
  return json(200, {
    url: buildAuthUrl({ clientId: secret.clientId, redirectUri: await callbackUri(), state }),
  });
}

async function googleCallback(query: Record<string, string | undefined>): Promise<Reply> {
  const origin = await siteOrigin();

  if (query.error) return redirect(`${origin}/?google=error&reason=${encodeURIComponent(query.error)}`);
  if (!query.code || !query.state) {
    return redirect(`${origin}/?google=error&reason=missing_code_or_state`);
  }

  // Single-use: a replayed state has already been deleted and yields no owner.
  const owner = await consumeOauthState(query.state);
  if (!owner) return redirect(`${origin}/?google=error&reason=invalid_state`);

  try {
    const secret = await readSecret();
    const { refreshToken, accessToken } = await exchangeCode({
      code: query.code,
      redirectUri: await callbackUri(),
      secret,
    });
    await writeRefreshToken(refreshToken);

    const email = await primaryCalendarEmail(accessToken);
    await putGoogleLink({
      owner,
      email,
      status: 'CONNECTED',
      connectedAt: new Date().toISOString(),
    });
    // Lets the scheduled sync find this owner without a redeploy.
    await registerOwner(owner);

    // Kick off the first sync so the calendar is populated on return.
    await lambda.send(
      new InvokeCommand({
        FunctionName: CALENDAR_SYNC_FN,
        InvocationType: 'Event',
        Payload: Buffer.from(JSON.stringify({ owner, full: true })),
      }),
    );

    return redirect(`${origin}/?google=connected`);
  } catch (err) {
    console.error('OAuth callback failed', err);
    return redirect(
      `${origin}/?google=error&reason=${encodeURIComponent((err as Error).message.slice(0, 120))}`,
    );
  }
}
