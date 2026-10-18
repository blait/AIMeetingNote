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
import { ulid } from 'ulid';
import { authenticate, Forbidden, personalTeam, requireAdmin, Unauthorized } from '../lib/auth';
import type { Caller } from '../lib/auth';
import {
  deleteMeeting,
  deleteShares,
  getMeeting,
  keys,
  listMeetingsForTeams,
  putMeeting,
  registerTeam,
  reindexShares,
  setMeetingTeams,
  teamsOfMeeting,
  updateMeeting,
} from '../lib/ddb';
import type { MeetingItem, TimeSource } from '../lib/ddb';
import { renderDialogue } from '../lib/diarize';
import type { DialogueTurn } from '../lib/diarize';
import { resolveMediaFormat } from '../lib/media';
import {
  addToAdmins,
  addToTeam,
  changeOwnPassword,
  deleteUser,
  inviteUser,
  listTeamGroups,
  listUsers,
  liveTeams,
  removeFromAdmins,
  removeFromTeam,
  resetTemporaryPassword,
  UserError,
} from '../lib/users';
import { DATA_BUCKET, getJson, getText, putText, s3 } from '../lib/s3io';

const lambda = new LambdaClient({});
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

class BadRequest extends Error {}
class NotFound extends Error {}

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

export const handler = async (event: FunctionUrlEvent): Promise<Reply> => {
  const method = event.requestContext.http.method;
  // Strip the /api prefix that CloudFront forwards verbatim.
  const path = (event.rawPath ?? event.requestContext.http.path).replace(/^\/api/, '') || '/';
  const query = event.queryStringParameters ?? {};

  try {
    const caller = await authenticate(event.headers);

    if (method === 'GET' && path === '/session') return await sessionRoute(caller);
    if (method === 'POST' && path === '/password') return await changePasswordRoute(caller, event);
    if (method === 'GET' && path === '/meetings') return await listRoute(caller, query);
    if (method === 'POST' && path === '/uploads') return await createUpload(caller, event);

    // Everything below manages users, so it is admin-only.
    if (path === '/admin/users' || path.startsWith('/admin/users/')) {
      requireAdmin(caller);
      if (method === 'GET' && path === '/admin/users') {
        return json(200, { users: await listUsers(), teams: await listTeamGroups() });
      }
      if (method === 'POST' && path === '/admin/users') {
        const body = parseBody<{ email?: string; teamId?: string; asAdmin?: boolean }>(event);
        if (!body.email || !body.teamId) throw new BadRequest('email and teamId are required');
        const user = await inviteUser({
          email: body.email,
          teamId: body.teamId,
          asAdmin: body.asAdmin,
        });
        // Makes the new team visible to the scheduled reaper.
        await registerTeam(body.teamId.trim().toLowerCase());
        return json(201, { user });
      }

      const userMatch = /^\/admin\/users\/([^/]+)(\/[^/]+)?$/.exec(path);
      if (userMatch) {
        const username = decodeURIComponent(userMatch[1]!);
        const sub = userMatch[2];

        if (method === 'DELETE' && !sub) {
          // Removing your own account would lock you out of administration.
          if (username === caller.email) throw new BadRequest('본인 계정은 삭제할 수 없습니다');
          await deleteUser(username);
          return json(200, { message: 'Deleted', username });
        }
        if (method === 'POST' && sub === '/teams') {
          const body = parseBody<{ teamId?: string; remove?: boolean }>(event);
          if (!body.teamId) throw new BadRequest('teamId is required');
          if (body.remove) await removeFromTeam(username, body.teamId);
          else {
            await addToTeam(username, body.teamId);
            await registerTeam(body.teamId.trim().toLowerCase());
          }
          return json(200, { message: 'Updated' });
        }
        if (method === 'POST' && sub === '/reset-password') {
          // Re-issues a temporary password for a user who never signed in or
          // whose seven-day window lapsed.
          return json(200, { temporaryPassword: await resetTemporaryPassword(username) });
        }
        if (method === 'POST' && sub === '/admin') {
          const body = parseBody<{ remove?: boolean }>(event);
          if (body.remove) {
            if (username === caller.email) throw new BadRequest('본인의 관리자 권한은 해제할 수 없습니다');
            await removeFromAdmins(username);
          } else {
            await addToAdmins(username);
          }
          return json(200, { message: 'Updated' });
        }
      }
    }

    const match = /^\/meetings\/([^/]+)(\/[^/]+)?$/.exec(path);
    if (match) {
      const meetingId = decodeURIComponent(match[1]!);
      const sub = match[2];
      const meeting = await requireOwnedMeeting(caller, meetingId);

      if (method === 'GET' && !sub) return json(200, meeting);
      if (method === 'DELETE' && !sub) return await deleteRoute(meeting);
      if (method === 'GET' && sub === '/transcript') return await transcriptRoute(meeting);
      if (method === 'GET' && sub === '/turns') return await turnsRoute(meeting);
      if (method === 'GET' && sub === '/note') return await noteRoute(meeting);
      if (method === 'PUT' && sub === '/note') return await saveNoteRoute(meeting, event);
      if (method === 'PATCH' && !sub) return await patchRoute(caller, meeting, event);
      if (method === 'POST' && sub === '/speakers') return await speakersRoute(meeting, event);
      if (method === 'POST' && sub === '/regenerate-note') return await regenerateRoute(meeting);
    }

    return json(404, { message: `No route for ${method} ${path}` });
  } catch (err) {
    if (err instanceof Unauthorized) return json(401, { message: err.message });
    if (err instanceof Forbidden) return json(403, { message: err.message });
    if (err instanceof UserError) return json(400, { message: err.message });
    if (err instanceof BadRequest) return json(400, { message: err.message });
    if (err instanceof NotFound) return json(404, { message: err.message });
    console.error('Unhandled error', err);
    return json(500, { message: 'Internal error' });
  }
};

/**
 * Team membership check on every meeting route, so ids are not a capability.
 *
 * A 404 rather than a 403 on purpose: a caller outside the team should not be
 * able to confirm that a given meeting id exists.
 */
async function requireOwnedMeeting(caller: Caller, meetingId: string): Promise<MeetingItem> {
  const meeting = await getMeeting(meetingId);
  if (!meeting) throw new NotFound('Meeting not found');
  // Visible through any of the meeting's teams, not just its primary one.
  const mine = new Set(await liveTeams(caller));
  // Must agree with the list query, which also uses live groups: a row the user
  // can see must not 404 when opened.
  if (!teamsOfMeeting(meeting).some((t) => mine.has(t))) {
    throw new NotFound('Meeting not found');
  }
  return meeting;
}

/**
 * Changes the caller's own password.
 *
 * Not an admin route: any signed-in user may change their own password, and the
 * username comes from the verified token rather than the request body, so this
 * cannot be aimed at somebody else's account.
 */
async function changePasswordRoute(caller: Caller, event: FunctionUrlEvent): Promise<Reply> {
  const body = parseBody<{ currentPassword?: string; newPassword?: string }>(event);
  if (!caller.email) throw new BadRequest('계정에 이메일이 없습니다');

  await changeOwnPassword({
    username: caller.email,
    currentPassword: body.currentPassword ?? '',
    newPassword: body.newPassword ?? '',
  });

  return json(200, { message: '비밀번호가 변경되었습니다' });
}

/** What the SPA needs to render itself: identity, teams, and admin status. */
async function sessionRoute(caller: Caller): Promise<Reply> {
  // Read groups live: a team added after sign-in is missing from the token, and
  // the user would otherwise have to log out to see it.
  const current = await liveTeams(caller);
  return json(200, {
    sub: caller.sub,
    email: caller.email,
    teams: current.filter((t) => !t.startsWith('personal-')),
    primaryTeam: caller.primaryTeam,
    isPersonal: caller.primaryTeam.startsWith('personal-'),
    isAdmin: caller.isAdmin,
    /** The caller's own private team id, so the UI can label and select it. */
    personalTeam: personalTeam(caller.sub),
  });
}

/** Validates an ISO-8601 instant and normalizes it to UTC. */
function parseInstant(value: string, field: string): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new BadRequest(`${field} must be an ISO-8601 instant`);
  return new Date(ms).toISOString();
}

async function listRoute(
  caller: Caller,
  query: Record<string, string | undefined>,
): Promise<Reply> {
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  const from = query.from ? parseInstant(query.from, 'from') : new Date(now - 60 * dayMs).toISOString();
  const to = query.to ? parseInstant(query.to, 'to') : new Date(now + 60 * dayMs).toISOString();

  // Live groups, not the token's snapshot. Otherwise a meeting moved to a team the
  // user joined after signing in would vanish from their own list — the same
  // disappearing-data failure as a mismatched index key.
  return json(200, { meetings: await listMeetingsForTeams(await liveTeams(caller), from, to) });
}

/**
 * Creates the meeting record and returns a presigned PUT.
 *
 * The Content-Type is echoed back exactly: browsers report `.m4a` as
 * `audio/x-m4a`, `audio/mp4`, or nothing at all, and any mismatch between the
 * signature and the upload fails with SignatureDoesNotMatch.
 */
async function createUpload(caller: Caller, event: FunctionUrlEvent): Promise<Reply> {
  const body = parseBody<{
    filename?: string;
    contentType?: string;
    /** The meeting's start instant, to the minute. */
    startUtc?: string;
    /** Known up front only for in-browser recordings. */
    durationSec?: number;
    title?: string;
    attendees?: string[];
    /** 'recorder' when captured in the browser, 'user' when picked in the form. */
    timeSource?: TimeSource;
  }>(event);

  if (!body.filename) throw new BadRequest('filename is required');

  const contentType = body.contentType?.trim() || 'application/octet-stream';
  const mediaFormat = resolveMediaFormat(contentType, body.filename);
  if (!mediaFormat) {
    throw new BadRequest(
      `Unsupported audio format (${contentType}). Supported: mp3, mp4, m4a, wav, flac, ogg, webm, amr`,
    );
  }

  const meetingId = ulid();
  const key = `uploads/${meetingId}/${slugifyFilename(body.filename)}`;
  const nowIso = new Date().toISOString();

  // A time supplied here is authoritative; ingest only fills the duration in.
  const timeSource: TimeSource =
    body.timeSource === 'recorder' ? 'recorder' : body.startUtc ? 'user' : 'upload';
  const startUtc = body.startUtc ? parseInstant(body.startUtc, 'startUtc') : nowIso;

  const durationSec =
    typeof body.durationSec === 'number' && body.durationSec > 0 ? body.durationSec : undefined;

  const attendees = (body.attendees ?? [])
    .map((a) => a.trim())
    .filter(Boolean)
    .slice(0, 40);

  const title = body.title?.trim() || undefined;

  const item: MeetingItem = {
    ...keys.meeting(meetingId),
    ...keys.gsi1(caller.primaryTeam, startUtc),
    meetingId,
    teamId: caller.primaryTeam,
    teams: [caller.primaryTeam],
    owner: caller.sub,
    ownerEmail: caller.email,
    status: 'PENDING_UPLOAD',
    originalFilename: body.filename,
    // Shown on the calendar until the note supplies a real title.
    title: title ?? body.filename,
    titleOverride: title,
    startUtc,
    endUtc: durationSec ? new Date(Date.parse(startUtc) + durationSec * 1000).toISOString() : undefined,
    durationSec,
    timeSource,
    attendees: attendees.length ? attendees : undefined,
    audioKey: key,
    mediaFormat,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  await putMeeting(item);
  // Makes this team visible to the scheduled reaper.
  await registerTeam(caller.primaryTeam);

  const url = await getSignedUrl(
    s3,
    new PutObjectCommand({ Bucket: DATA_BUCKET, Key: key, ContentType: contentType }),
    { expiresIn: PRESIGN_EXPIRY_SEC },
  );

  return json(201, { meetingId, key, url, contentType, mediaFormat, expiresIn: PRESIGN_EXPIRY_SEC });
}

async function transcriptRoute(meeting: MeetingItem): Promise<Reply> {
  if (!meeting.dialogueTextKey) throw new NotFound('Transcript not ready');
  // Markdown, same as the note, so both render identically in the UI.
  return text(200, await getText(meeting.dialogueTextKey), 'text/markdown; charset=utf-8');
}

/**
 * Speaker turns as data, for the chat-bubble view.
 *
 * The markdown route above cannot serve this: bubbles need each turn separately to
 * group consecutive ones and colour by speaker, and re-parsing rendered markdown on
 * the client would be a second, weaker parser of our own output.
 *
 * Prefers the reconciled turns — the model's corrected wording — and falls back to
 * the raw Transcribe turns, which is what exists for meetings processed before the
 * second engine, or when reconciling failed.
 */
async function turnsRoute(meeting: MeetingItem): Promise<Reply> {
  const key = meeting.reconciledKey ?? meeting.dialogueKey;
  if (!key) throw new NotFound('Transcript not ready');
  const { turns } = await getJson<{ turns: DialogueTurn[] }>(key);
  return json(200, {
    turns,
    speakerMap: meeting.speakerMap ?? {},
    /** Lets the UI say whether the text was corrected or is the raw engine output. */
    refined: Boolean(meeting.reconciledKey),
    /** Raw because the second engine failed, not because it was switched off. */
    refineFailed: !meeting.reconciledKey && Boolean(meeting.refineFailure),
  });
}

async function noteRoute(meeting: MeetingItem): Promise<Reply> {
  if (!meeting.noteKey) throw new NotFound('Note not ready');
  return text(200, await getText(meeting.noteKey), 'text/markdown; charset=utf-8');
}

/** An hour-long meeting note runs ~10 KB; this leaves generous headroom. */
const MAX_NOTE_BYTES = 256 * 1024;

/**
 * Saves a hand-edited note.
 *
 * The edit is marked so regeneration cannot silently discard it: an LLM rewrite
 * would otherwise overwrite work the user typed by hand.
 */
async function saveNoteRoute(meeting: MeetingItem, event: FunctionUrlEvent): Promise<Reply> {
  const body = parseBody<{ note?: string }>(event);
  if (typeof body.note !== 'string') throw new BadRequest('note is required');

  const note = body.note.trim();
  if (!note) throw new BadRequest('빈 노트는 저장할 수 없습니다');
  if (Buffer.byteLength(note, 'utf8') > MAX_NOTE_BYTES) {
    throw new BadRequest('노트가 너무 깁니다 (최대 256KB)');
  }

  // Reuse the existing key so the note keeps one canonical location, and create
  // one for a meeting whose generation failed but which the user wants to write up.
  const noteKey = meeting.noteKey ?? `notes/${meeting.meetingId}/note.md`;
  await putText(noteKey, note, 'text/markdown; charset=utf-8');

  await updateMeeting(meeting.meetingId, {
    noteKey,
    notePreview: note.slice(0, 500),
    noteEditedAt: new Date().toISOString(),
    // A meeting whose note was written by hand is done, whatever the pipeline said.
    ...(meeting.status === 'FAILED' ? { status: 'DONE' as const, failureReason: undefined } : {}),
  });

  return json(200, { message: 'Saved', noteKey });
}

/** Edits the calendar entry: title, time, attendees, free-text notes. */
async function patchRoute(
  caller: Caller,
  meeting: MeetingItem,
  event: FunctionUrlEvent,
): Promise<Reply> {
  const body = parseBody<{
    title?: string;
    startUtc?: string;
    durationSec?: number;
    attendees?: string[];
    notes?: string;
    /** A team the caller belongs to, or 'personal' for their private team. */
    teamId?: string;
    /** Full replacement set; the first entry becomes the primary team. */
    teams?: string[];
  }>(event);

  const patch: Partial<MeetingItem> = {};

  /**
   * Reassigning the team changes who can see the meeting, so it is restricted to
   * the uploader and admins — a teammate should not be able to move a colleague's
   * meeting out of the shared calendar, nor push a private one into it.
   *
   * The destination must be a team the caller belongs to, or they could hand a
   * meeting to a team they cannot see and lose it.
   */
  let newTeams: string[] | undefined;
  if (body.teams !== undefined || body.teamId !== undefined) {
    const isOwner = meeting.owner === caller.sub;
    if (!isOwner && !caller.isAdmin) {
      throw new Forbidden('회의를 올린 사람 또는 관리자만 공유 범위를 바꿀 수 있습니다');
    }

    // `personal` is the UI's word for the caller's own private team.
    const requested = body.teams ?? [body.teamId!];
    const resolved = requested
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean)
      .map((t) => (t === 'personal' ? personalTeam(caller.sub) : t));

    if (resolved.length === 0) throw new BadRequest('공유 범위를 하나 이상 선택해 주세요');

    // Checked against live groups, not the token: the UI offers teams from the
    // live list, so validating against a stale token would reject a team the user
    // was just shown.
    const allowed = new Set(await liveTeams(caller));
    const forbidden = resolved.filter((t) => !allowed.has(t));
    if (forbidden.length > 0) {
      throw new BadRequest(`본인이 속한 팀으로만 공유할 수 있습니다: ${forbidden.join(', ')}`);
    }

    // A private team cannot be combined with shared ones: it would say both
    // "only me" and "the whole team".
    const personal = resolved.filter((t) => t.startsWith('personal-'));
    if (personal.length > 0 && resolved.length > 1) {
      throw new BadRequest('"나만 보기"는 다른 팀과 함께 선택할 수 없습니다');
    }

    newTeams = [...new Set(resolved)];
  }

  if (body.title !== undefined) {
    const title = body.title.trim();
    // An explicit title must survive note regeneration, hence the override.
    patch.titleOverride = title || undefined;
    patch.title = title || meeting.originalFilename;
  }

  if (body.startUtc !== undefined) {
    const startUtc = parseInstant(body.startUtc, 'startUtc');
    patch.startUtc = startUtc;
    patch.timeSource = 'user';
    const duration = body.durationSec ?? meeting.durationSec;
    if (duration) patch.endUtc = new Date(Date.parse(startUtc) + duration * 1000).toISOString();
    // Moving the meeting moves its position in the calendar index. Use the team
    // being set in this same request when there is one, so the two edits do not
    // fight over the key.
    Object.assign(patch, keys.gsi1(newTeams?.[0] ?? meeting.teamId ?? `personal-${meeting.owner}`, startUtc));
  }

  if (body.durationSec !== undefined) {
    if (body.durationSec <= 0) throw new BadRequest('durationSec must be positive');
    patch.durationSec = body.durationSec;
    const start = patch.startUtc ?? meeting.startUtc;
    patch.endUtc = new Date(Date.parse(start) + body.durationSec * 1000).toISOString();
  }

  if (body.attendees !== undefined) {
    const attendees = body.attendees.map((a) => a.trim()).filter(Boolean).slice(0, 40);
    patch.attendees = attendees.length ? attendees : undefined;
  }

  if (body.notes !== undefined) patch.notes = body.notes.slice(0, 4000) || undefined;

  if (Object.keys(patch).length === 0 && !newTeams) throw new BadRequest('Nothing to update');

  if (Object.keys(patch).length > 0) await updateMeeting(meeting.meetingId, patch);

  // Share pointers are written after the meeting, so they index the settled time.
  if (newTeams) {
    await setMeetingTeams({ ...meeting, ...patch }, newTeams);
  } else if (patch.startUtc) {
    // Pointers carry the start time in their index key, so they must follow it.
    await reindexShares(meeting, patch.startUtc);
  }

  return json(200, { message: 'Updated', ...patch, ...(newTeams ? { teams: newTeams } : {}) });
}

/**
 * Removes the meeting record. The S3 objects are left to their lifecycle rules
 * rather than deleted here, so a mistaken click stays recoverable.
 */
async function deleteRoute(meeting: MeetingItem): Promise<Reply> {
  // Pointers first: a leftover pointer would show an empty row in another
  // team's calendar.
  await deleteShares(meeting.meetingId);
  await deleteMeeting(meeting.meetingId);
  return json(200, { message: 'Deleted', meetingId: meeting.meetingId });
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
    await putText(
      meeting.dialogueTextKey,
      renderDialogue(turns, {
        speakerMap: clean,
        title: meeting.title,
        startUtc: meeting.startUtc,
        durationSec: meeting.durationSec,
      }),
      'text/markdown; charset=utf-8',
    );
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
