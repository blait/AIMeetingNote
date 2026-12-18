/**
 * Which tasks a caller may see and touch — decided from the meeting or team, live,
 * the same way the meeting list decides it. Nothing about access is stored on a task.
 */
import { canRead } from '../lib/access';
import { getMeeting, listMeetingsForTeams, teamsOfMeeting } from '../lib/ddb';
import type { MeetingItem } from '../lib/ddb';
import type { TaskHome, TaskItem } from './model';
import { getTask, listTasksOf } from './store';

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** A team id as users.ts makes them, or a personal scope. */
const SCOPE = /^[a-z0-9][a-z0-9-]{0,80}$/;

export interface TaskView extends Omit<TaskItem, 'pk' | 'sk'> {
  /** The meeting's teams, or the one team a hand-added task belongs to. */
  teams: string[];
  meetingTitle?: string;
  meetingStartUtc?: string;
}

/** A home string from a request, checked for shape only. */
export function parseHome(raw: string): TaskHome | undefined {
  if (raw.startsWith('m.') && ULID.test(raw.slice(2))) return raw as TaskHome;
  if (raw.startsWith('s.') && SCOPE.test(raw.slice(2))) return raw as TaskHome;
  return undefined;
}

/**
 * The home's meeting (for a meeting task) if the caller may use it; undefined
 * otherwise — a missing and a forbidden home look the same.
 */
export async function homeAccess(
  teams: string[],
  home: TaskHome,
): Promise<{ ok: true; meeting?: MeetingItem } | { ok: false }> {
  if (home.startsWith('s.')) return teams.includes(home.slice(2)) ? { ok: true } : { ok: false };
  const meeting = await getMeeting(home.slice(2));
  return meeting && canRead(meeting, teams) ? { ok: true, meeting } : { ok: false };
}

/** A task the caller may use, or undefined. */
export async function readableTask(teams: string[], home: TaskHome, taskId: string) {
  if (!ULID.test(taskId)) return undefined;
  const access = await homeAccess(teams, home);
  if (!access.ok) return undefined;
  const task = await getTask(home, taskId);
  return task ? { task, meeting: access.meeting } : undefined;
}

export function toView(t: TaskItem, meeting?: MeetingItem): TaskView {
  const { pk: _pk, sk: _sk, ...rest } = t;
  return {
    ...rest,
    teams: meeting ? teamsOfMeeting(meeting) : [t.scope!],
    ...(meeting ? { meetingTitle: meeting.title ?? meeting.originalFilename, meetingStartUtc: meeting.startUtc } : {}),
  };
}

/**
 * Every task `callerTeams` may see among `queryTeams`: the tasks of readable
 * meetings in the window, and the hand-added tasks of those teams.
 */
export async function readableTasks(
  callerTeams: string[],
  queryTeams: string[],
  fromUtc: string,
  toUtc: string,
): Promise<TaskView[]> {
  const meetings = (await listMeetingsForTeams(queryTeams, fromUtc, toUtc)).filter(
    (m) => m.tasksExtractedAt && canRead(m, callerTeams),
  );
  const byId = new Map(meetings.map((m) => [m.meetingId, m]));
  const homes: TaskHome[] = [
    ...meetings.map((m) => `m.${m.meetingId}` as TaskHome),
    ...queryTeams.filter((t) => callerTeams.includes(t)).map((t) => `s.${t}` as TaskHome),
  ];
  const tasks = await listTasksOf(homes);
  return tasks.map((t) => toView(t, t.meetingId ? byId.get(t.meetingId) : undefined));
}
