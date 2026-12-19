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
import { canRead } from '../lib/access';
import { authenticate, Forbidden, PERSONAL_TEAM_PREFIX, personalTeam, requireAdmin, Unauthorized } from '../lib/auth';
import type { Caller } from '../lib/auth';
import { createKey, KeyError, listKeys, revokeAllKeys, revokeKey } from '../lib/mcpKeys';
import {
  claimRecording,
  deleteMeeting,
  deleteShares,
  getMeeting,
  getPreferences,
  keys,
  listMeetingsForTeams,
  putMeeting,
  putPreferences,
  reclaimRecording,
  registerTeam,
  reindexShares,
  setMeetingTeams,
  teamNameUsed,
  updateMeeting,
} from '../lib/ddb';
import type { MeetingItem, TimeSource } from '../lib/ddb';
import { renderDialogue } from '../lib/diarize';
import type { DialogueTurn } from '../lib/diarize';
import { resolveMediaFormat } from '../lib/media';
import {
  AccountUnavailable,
  addToAdmins,
  addToTeam,
  changeOwnPassword,
  deleteUser,
  IdentityLookupFailed,
  createTeam,
  inviteUser,
  listTeamGroups,
  listUsers,
  liveIdentity,
  removeFromAdmins,
  removeFromTeam,
  resetTemporaryPassword,
  UserError,
  validateTeamId,
  verifyOwnPassword,
} from '../lib/users';
import { DATA_BUCKET, getJson, getText, putText, s3 } from '../lib/s3io';
import { invokeGraph, readableGraph } from '../lib/graph-client';
import { startIndexing } from '../lib/search-client';
import { searchMeetings } from '../search/search';
import { warm as warmSearch } from '../search/opensearch';
import { parseHome, readableTask, readableTasks, toView } from '../tasks/access';
import { TASK_LIMITS, validDate } from '../tasks/model';
import type { TaskHome, TaskItem } from '../tasks/model';
import { deleteTask, deleteTasks, homePk, listTasksAt, putTask, taskSk, updateTask } from '../tasks/store';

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
/** The recording is already a meeting; the client may drop its local copy. */
class AlreadyUploaded extends Error {
  constructor(readonly meetingId: string) {
    super('이미 업로드된 녹음입니다. 이 브라우저에 남은 사본은 삭제해도 됩니다.');
  }
}

/**
 * A claim younger than this whose meeting is missing belongs to a request still
 * writing it; older, the meeting was deleted on purpose.
 */
const CLAIM_IN_FLIGHT_MS = 60_000;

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
    const caller = await withLiveIdentity(await authenticate(event.headers));

    if (method === 'GET' && path === '/session') return await sessionRoute(caller);
    if (method === 'GET' && path === '/preferences') return json(200, await getPreferences(caller.sub));
    if (method === 'GET' && path === '/graph') return await graphRoute(caller, query);
    if (method === 'GET' && path === '/search') return await searchRoute(caller, query);
    if (method === 'POST' && path === '/search/warm') {
      // Best effort: the page asks when the search box gets focus; failure changes nothing.
      await warmSearch().catch((err: Error) => console.warn(`Search warm-up failed: ${err.message}`));
      return json(200, { ok: true });
    }
    if (method === 'GET' && path === '/tasks') return await listTasksRoute(caller, query);
    if (method === 'POST' && path === '/tasks') return await createTaskRoute(caller, event);
    const taskMatch = /^\/tasks\/([^/]+)\/([^/]+)$/.exec(path);
    if (taskMatch && (method === 'PATCH' || method === 'DELETE')) {
      return await taskRoute(caller, method, decodeURIComponent(taskMatch[1]!), decodeURIComponent(taskMatch[2]!), event);
    }
    if (method === 'PUT' && path === '/preferences') return await savePreferencesRoute(caller, event);
    if (method === 'POST' && path === '/password') return await changePasswordRoute(caller, event);
    if (path === '/mcp-keys' || path.startsWith('/mcp-keys/')) return await mcpKeysRoute(caller, method, path, event);
    if (method === 'GET' && path === '/meetings') return await listRoute(caller, query);
    if (method === 'POST' && path === '/uploads') return await createUpload(caller, event);
    if (method === 'POST' && path === '/invitations') return await invitationRoute(caller, event);
    if (method === 'POST' && path === '/teams') return await createTeamRoute(caller, event);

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
          const deletedSub = await deleteUser(username);
          // Their keys would fail anyway — the account is gone — but nothing should
          // be left lying around that a re-created account could ever be matched to.
          if (deletedSub) await revokeAllKeys(deletedSub);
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
    if (err instanceof AccountUnavailable) return json(401, { message: '계정을 사용할 수 없습니다' });
    if (err instanceof IdentityLookupFailed) {
      console.error(`Identity lookup failed: ${err.message}`);
      return json(503, { message: '계정 정보를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요' });
    }
    if (err instanceof KeyError) return json(400, { message: err.message });
    if (err instanceof Forbidden) return json(403, { message: err.message });
    if (err instanceof UserError) return json(400, { message: err.message });
    if (err instanceof BadRequest) return json(400, { message: err.message });
    if (err instanceof NotFound) return json(404, { message: err.message });
    if (err instanceof AlreadyUploaded) {
      return json(409, { message: err.message, code: 'already_uploaded', meetingId: err.meetingId });
    }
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
  // Visible through any of the meeting's teams, not just its primary one, and
  // judged on live teams like the list query: a row the user can see must not 404
  // when opened.
  if (!meeting || !canRead(meeting, caller.teams)) throw new NotFound('Meeting not found');
  return meeting;
}

/**
 * Replaces the token's sign-in snapshot with who the caller is now.
 *
 * Done once, before any route, so no route can act on a stale answer: a deleted or
 * disabled account is refused here, a removed team is gone, and admin rights are
 * current. See `liveIdentity` for the two ways this went wrong before.
 */
async function withLiveIdentity(caller: Caller): Promise<Caller> {
  const live = await liveIdentity(caller);
  const shared = live.teams.filter((t) => !t.startsWith(PERSONAL_TEAM_PREFIX));
  return {
    ...caller,
    teams: live.teams,
    isAdmin: live.isAdmin,
    primaryTeam: shared[0] ?? personalTeam(caller.sub),
  };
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
  // A password change is what someone does when they suspect a leak, so keys
  // minted with the old password go too.
  const revoked = await revokeAllKeys(caller.sub);

  return json(200, {
    message: revoked
      ? `비밀번호가 변경되었습니다. 에이전트 연결 키 ${revoked}개도 폐기했습니다`
      : '비밀번호가 변경되었습니다',
  });
}

/**
 * The caller's own agent connection keys: list, create, revoke.
 *
 * Creating one asks for the current password again. A signed-in session lasts
 * eight hours; a key can last a year, and outlives a password change only if it
 * was minted with the password — so a stolen session alone must not be enough.
 */
async function mcpKeysRoute(
  caller: Caller,
  method: string,
  path: string,
  event: FunctionUrlEvent,
): Promise<Reply> {
  if (method === 'GET' && path === '/mcp-keys') {
    return json(200, { keys: await listKeys(caller.sub) });
  }
  if (method === 'POST' && path === '/mcp-keys') {
    const body = parseBody<{ name?: string; expiresInDays?: number; password?: string }>(event);
    if (!caller.email) throw new BadRequest('계정에 이메일이 없습니다');
    await verifyOwnPassword(caller.email, body.password ?? '');
    const { key, meta } = await createKey(caller, body.name ?? '', Number(body.expiresInDays ?? 90));
    console.log(`MCP key created: keyId=${meta.keyId} sub=${caller.sub} expires=${meta.expiresAt}`);
    return json(201, { key, ...meta });
  }
  const one = /^\/mcp-keys\/([0-9A-Z]{26})$/.exec(path);
  if (method === 'DELETE' && one) {
    if (!(await revokeKey(caller.sub, one[1]!))) throw new NotFound('Key not found');
    console.log(`MCP key revoked: keyId=${one[1]} sub=${caller.sub}`);
    return json(200, { message: 'Revoked' });
  }
  throw new NotFound(`No route for ${method} ${path}`);
}

/** What the SPA needs to render itself: identity, teams, and admin status. */
/**
 * Invites someone into one of the caller's own teams. Open to every signed-in user;
 * the bounds are what keep that safe. Only a team the caller already belongs to —
 * an admin may name any team, as in user management. Never admin rights. Never an
 * existing account: `inviteUser` refuses an email that is already registered, so
 * nobody's password or groups can be touched this way.
 */
async function invitationRoute(caller: Caller, event: FunctionUrlEvent): Promise<Reply> {
  const body = parseBody<{ email?: string; teamId?: string }>(event);
  if (!body.email || !body.teamId) throw new BadRequest('email and teamId are required');
  const teamId = body.teamId.trim().toLowerCase();
  const ownTeams = caller.teams.filter((t) => !t.startsWith(PERSONAL_TEAM_PREFIX));
  if (!caller.isAdmin && !ownTeams.includes(teamId)) {
    throw new Forbidden('본인이 속한 팀으로만 초대할 수 있습니다');
  }
  const user = await inviteUser({ email: body.email, teamId });
  // Makes the team visible to the scheduled reaper, as the admin route does.
  await registerTeam(teamId);
  // Who let whom in is worth being able to answer later; the invitee is in Cognito.
  console.log(`Invitation: invitedBy=${caller.sub} team=${teamId}`);
  return json(201, { user });
}

/**
 * Lets any signed-in user start a team, with themselves as its first member.
 *
 * Bounded like invitations: a new name only. An existing team or one that ever
 * existed is refused, since either would let the creator read what it holds.
 */
async function createTeamRoute(caller: Caller, event: FunctionUrlEvent): Promise<Reply> {
  const body = parseBody<{ teamId?: string }>(event);
  if (!body.teamId) throw new BadRequest('teamId is required');
  const teamId = validateTeamId(body.teamId);
  if (await teamNameUsed(teamId)) {
    throw new UserError('예전에 쓰던 팀 이름이라 새로 만들 수 없습니다. 다른 이름을 골라 주세요');
  }
  await createTeam(teamId, caller.email ?? caller.sub);
  // Makes the team visible to the scheduled reaper, and marks the name as used.
  await registerTeam(teamId);
  console.log(`Team created: teamId=${teamId} by=${caller.sub}`);
  return json(201, { teamId });
}

/**
 * The knowledge graph of the meetings the caller may read, optionally narrowed to
 * one of their teams and to the last N days.
 */
async function graphRoute(caller: Caller, query: Record<string, string | undefined>): Promise<Reply> {
  let teams = caller.teams;
  if (query.team) {
    const wanted = query.team === 'personal' ? personalTeam(caller.sub) : query.team.trim().toLowerCase();
    if (!caller.teams.includes(wanted)) throw new Forbidden('속해 있지 않은 팀입니다');
    teams = [wanted];
  }
  const days = Math.min(Math.max(Number(query.days) || 180, 7), 730);
  const now = Date.now();
  const graph = await readableGraph(
    caller.teams,
    teams,
    new Date(now - days * 86_400_000).toISOString(),
    new Date(now + 30 * 86_400_000).toISOString(),
  );
  return json(200, graph);
}

/**
 * Searches the title, note and transcript of the meetings the caller may read —
 * by words (Korean-aware) and by meaning — optionally within one of their teams.
 */
async function searchRoute(caller: Caller, query: Record<string, string | undefined>): Promise<Reply> {
  const q = (query.q ?? '').trim();
  if (!q) throw new BadRequest('검색어를 입력해 주세요');
  if (q.length > 100) throw new BadRequest('검색어는 100자까지입니다');
  let teams = caller.teams;
  if (query.team) {
    const wanted = query.team === 'personal' ? personalTeam(caller.sub) : query.team.trim().toLowerCase();
    if (!caller.teams.includes(wanted)) throw new Forbidden('속해 있지 않은 팀입니다');
    teams = [wanted];
  }
  const days = Math.min(Math.max(Number(query.days) || 730, 7), 730);
  const now = Date.now();
  const result = await searchMeetings({
    callerTeams: caller.teams,
    queryTeams: teams,
    fromUtc: new Date(now - days * 86_400_000).toISOString(),
    toUtc: new Date(now + 30 * 86_400_000).toISOString(),
    query: q,
    limit: 30,
  });
  console.log(`Search: ${result.results.length} meetings of ${result.searched}`);
  return json(200, result);
}

// ------------------------------------------------------------------ tasks

/** The teams a request may look at: all of the caller's, or one of them. */
function scopeTeams(caller: Caller, team?: string): string[] {
  if (!team) return caller.teams;
  const wanted = team === 'personal' ? personalTeam(caller.sub) : team.trim().toLowerCase();
  if (!caller.teams.includes(wanted)) throw new Forbidden('속해 있지 않은 팀입니다');
  return [wanted];
}

/** Every task the caller may see: of readable meetings in the last year, and added by hand to their teams. */
async function listTasksRoute(caller: Caller, query: Record<string, string | undefined>): Promise<Reply> {
  const days = Math.min(Math.max(Number(query.days) || 365, 7), 730);
  const now = Date.now();
  const tasks = await readableTasks(
    caller.teams,
    scopeTeams(caller, query.team),
    new Date(now - days * 86_400_000).toISOString(),
    new Date(now + 30 * 86_400_000).toISOString(),
  );
  return json(200, { tasks });
}

type TaskFields = Partial<Record<'title' | 'detail' | 'assignee' | 'dueDate' | 'account' | 'project', string | null>>;

/** The editable fields of a request body, checked; `null` or '' clears a field. */
function taskFields(body: TaskFields): Partial<TaskItem> {
  const out: Partial<TaskItem> = {};
  const text = (key: 'detail' | 'assignee' | 'account' | 'project', max: number) => {
    if (!(key in body)) return;
    const v = body[key];
    if (v !== null && typeof v !== 'string') throw new BadRequest(`${key} must be text`);
    const t = (v ?? '').trim();
    if (t.length > max) throw new BadRequest(`${key}는 ${max}자까지입니다`);
    out[key] = t || undefined;
  };
  if ('title' in body) {
    const t = typeof body.title === 'string' ? body.title.trim() : '';
    if (!t) throw new BadRequest('할 일 제목을 입력해 주세요');
    if (t.length > TASK_LIMITS.title) throw new BadRequest(`제목은 ${TASK_LIMITS.title}자까지입니다`);
    out.title = t;
  }
  text('detail', TASK_LIMITS.detail);
  text('assignee', TASK_LIMITS.assignee);
  text('account', TASK_LIMITS.account);
  text('project', TASK_LIMITS.project);
  if ('dueDate' in body) {
    if (body.dueDate === null || body.dueDate === '') out.dueDate = undefined;
    else {
      const d = validDate(body.dueDate);
      if (!d) throw new BadRequest('기한은 YYYY-MM-DD 날짜여야 합니다');
      out.dueDate = d;
    }
    // A date set by hand replaces whatever was said in the meeting.
    out.dueText = undefined;
  }
  return out;
}

/** Adds a task by hand to one of the caller's teams, or to 나만 보기. */
async function createTaskRoute(caller: Caller, event: FunctionUrlEvent): Promise<Reply> {
  const body = parseBody<TaskFields & { scope?: string }>(event);
  if (!body.scope) throw new BadRequest('공유 범위를 골라 주세요');
  const [team] = scopeTeams(caller, body.scope);
  const fields = taskFields({ ...body, title: body.title ?? '' });
  const home = `s.${team}` as TaskHome;
  const taskId = ulid();
  const now = new Date().toISOString();
  const task: TaskItem = {
    pk: homePk(home),
    sk: taskSk(taskId),
    taskId,
    home,
    scope: team,
    title: fields.title!,
    ...fields,
    status: 'open',
    source: 'user',
    createdAt: now,
    updatedAt: now,
    createdBy: caller.email,
  };
  await putTask(task);
  return json(201, { task: toView(task) });
}

/** Edits, completes, reopens or deletes a task the caller may see. Missing and forbidden look the same. */
async function taskRoute(caller: Caller, method: string, rawHome: string, taskId: string, event: FunctionUrlEvent): Promise<Reply> {
  const home = parseHome(rawHome);
  const found = home ? await readableTask(caller.teams, home, taskId) : undefined;
  if (!home || !found) throw new NotFound('할 일을 찾을 수 없습니다');

  if (method === 'DELETE') {
    await deleteTask(home, taskId);
    return json(200, { message: 'Deleted' });
  }

  const body = parseBody<TaskFields & { status?: string }>(event);
  const patch = taskFields(body);
  const now = new Date().toISOString();
  if (body.status !== undefined) {
    if (body.status !== 'open' && body.status !== 'done') throw new BadRequest('status는 open 또는 done입니다');
    patch.status = body.status;
    patch.completedAt = body.status === 'done' ? now : undefined;
  }
  if (Object.keys(patch).length === 0) throw new BadRequest('바꿀 내용이 없습니다');
  patch.updatedAt = now;
  // A person's change, so a re-extraction of the meeting will not undo it.
  if (found.task.source === 'ai') patch.editedAt = now;
  const updated = await updateTask(home, taskId, patch);
  if (!updated) throw new NotFound('할 일을 찾을 수 없습니다');
  return json(200, { task: toView(updated, found.meeting) });
}

/** What a scope id may look like: a team id as `users.ts` creates them, or 나만 보기. */
const SCOPE_ID = /^(personal|[a-z0-9][a-z0-9-]{1,30})$/;
const HEX_COLOR = /^#[0-9a-f]{6}$/;
/** Far more scopes than anyone has; only there so the item stays small. */
const MAX_SCOPE_COLORS = 100;

/** Replaces the caller's scope colours with the map given. */
async function savePreferencesRoute(caller: Caller, event: FunctionUrlEvent): Promise<Reply> {
  const body = parseBody<{ scopeColors?: unknown }>(event);
  const raw = body.scopeColors;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequest('scopeColors must be an object of scope id → #rrggbb');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_SCOPE_COLORS) throw new BadRequest(`At most ${MAX_SCOPE_COLORS} scope colours`);
  const scopeColors: Record<string, string> = {};
  for (const [scope, color] of entries) {
    if (!SCOPE_ID.test(scope)) throw new BadRequest(`Not a scope id: ${scope.slice(0, 40)}`);
    if (typeof color !== 'string' || !HEX_COLOR.test(color.toLowerCase())) {
      throw new BadRequest(`Colour for ${scope} must be #rrggbb`);
    }
    scopeColors[scope] = color.toLowerCase();
  }
  await putPreferences(caller.sub, { scopeColors });
  return json(200, { scopeColors });
}

async function sessionRoute(caller: Caller): Promise<Reply> {
  // Live, not from the token: a team added after sign-in is missing from the
  // token, and the user would otherwise have to log out to see it.
  return json(200, {
    sub: caller.sub,
    email: caller.email,
    teams: caller.teams.filter((t) => !t.startsWith(PERSONAL_TEAM_PREFIX)),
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
  return json(200, { meetings: await listMeetingsForTeams(caller.teams, from, to) });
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

  // One meeting per browser recording; see `claimRecording`. Files picked from disk
  // carry no recorder clock, so the same file may still be uploaded twice on purpose.
  if (timeSource === 'recorder' && durationSec !== undefined) {
    const claim = { meetingId, audioKey: key, createdAt: nowIso };
    const earlier = await claimRecording(caller.sub, startUtc, durationSec, claim);
    if (earlier) {
      const existing = await getMeeting(earlier.meetingId);
      if (existing && existing.status !== 'PENDING_UPLOAD') throw new AlreadyUploaded(existing.meetingId);
      const inFlight = !existing && Date.now() - Date.parse(earlier.createdAt) < CLAIM_IN_FLIGHT_MS;
      if (existing || inFlight) {
        // The same recording, not yet arrived: a retry after a failed upload, or a
        // second tab racing the first. Both get the first meeting and its object, so
        // there is one meeting whichever upload finishes.
        return json(200, {
          meetingId: earlier.meetingId,
          key: earlier.audioKey,
          url: await presignUpload(earlier.audioKey, contentType),
          contentType,
          mediaFormat,
          expiresIn: PRESIGN_EXPIRY_SEC,
        });
      }
      // The meeting it became was deleted; uploading the local copy again is a
      // deliberate act, so it becomes a new meeting.
      await reclaimRecording(caller.sub, startUtc, durationSec, claim);
    }
  }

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

  const url = await presignUpload(key, contentType);

  return json(201, { meetingId, key, url, contentType, mediaFormat, expiresIn: PRESIGN_EXPIRY_SEC });
}

function presignUpload(key: string, contentType: string): Promise<string> {
  return getSignedUrl(s3, new PutObjectCommand({ Bucket: DATA_BUCKET, Key: key, ContentType: contentType }), {
    expiresIn: PRESIGN_EXPIRY_SEC,
  });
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
    /** AWS or customer side per speaker: customers on the left, AWS on the right. */
    speakerSides: meeting.speakerSides ?? {},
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
  await startIndexing({ op: 'index', meetingId: meeting.meetingId, parts: ['note'] });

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
    const allowed = new Set(caller.teams);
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
  if (patch.title !== undefined) {
    await startIndexing({ op: 'index', meetingId: meeting.meetingId, parts: ['title'] });
  }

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
  // Its graph goes too. A failure here leaves facts no read can reach — reads list
  // meetings first, and this one no longer exists — so it is logged, not fatal.
  if (meeting.graphStatus) {
    await invokeGraph({ op: 'drop', meetingId: meeting.meetingId }).catch((err: Error) =>
      console.error(`Graph for deleted meeting ${meeting.meetingId} not dropped: ${err.message}`),
    );
  }
  if (meeting.searchIndexedAt) {
    await startIndexing({ op: 'drop', meetingId: meeting.meetingId, counts: meeting.searchCounts });
  }
  // Its tasks live in its partition and would otherwise outlive it, unreadable.
  await deleteTasks(await listTasksAt(`m.${meeting.meetingId}`));
  return json(200, { message: 'Deleted', meetingId: meeting.meetingId });
}

/**
 * Names speakers, and puts them on AWS's side or the customer's, then re-renders the
 * dialogue with the new names.
 *
 * Body: `{ names: {label: name}, sides?: {label: "aws" | "customer" | "unknown"} }`,
 * or, as clients before sides sent it, the names map alone. Sides set here are
 * kept when the note is regenerated.
 */
async function speakersRoute(meeting: MeetingItem, event: FunctionUrlEvent): Promise<Reply> {
  const body = parseBody<Record<string, unknown>>(event);
  const map = (typeof body.names === 'object' && body.names ? body.names : body) as Record<string, unknown>;
  const known = new Set(meeting.speakers ?? []);
  const clean: Record<string, string> = {};
  for (const [label, name] of Object.entries(map)) {
    if (typeof name === 'string' && name.trim()) clean[label] = name.trim().slice(0, 60);
  }
  let sides: MeetingItem['speakerSides'];
  if (typeof body.sides === 'object' && body.sides) {
    sides = {};
    for (const [label, side] of Object.entries(body.sides as Record<string, unknown>)) {
      if (!known.has(label)) continue;
      if (side === 'aws' || side === 'customer' || side === 'unknown') sides[label] = side;
      else return json(400, { message: `Invalid side for ${label}` });
    }
  }

  await updateMeeting(meeting.meetingId, {
    speakerMap: clean,
    ...(sides ? { speakerSides: sides, speakerSidesEdited: true } : {}),
  });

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

  return json(200, { message: 'Speakers updated', speakerMap: clean, ...(sides ? { speakerSides: sides } : {}) });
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
