/**
 * TaskExtractFn: finds a meeting's to-dos after its note is written.
 *
 * Invoked asynchronously by summarize, so a slow or failed extraction never holds
 * up the note: the meeting is DONE either way, and `tasksStatus` says whether its
 * tasks were found. Re-running (after a regenerated note) replaces only AI tasks
 * nobody has touched.
 */
import { ulid } from 'ulid';
import { converseDetailed } from '../lib/bedrock';
import { getMeeting, listRecentMeetingsForTeams, teamsOfMeeting, updateMeeting } from '../lib/ddb';
import type { DialogueTurn } from '../lib/diarize';
import { getJson, getText } from '../lib/s3io';
import { transcriptLines } from '../graph/extract';
import { buildTaskPrompt, normalizeTask, parseTasks, planReplacement } from '../tasks/model';
import type { TaskHome, TaskItem } from '../tasks/model';
import { deleteTasks, homePk, listTasksAt, listTasksOf, putTask, taskSk } from '../tasks/store';

/** Tasks are short; the reply rarely passes 3k tokens. */
const MAX_TOKENS = 16_000;
const MAX_KNOWN_ACCOUNTS = 80;
const YEAR_MS = 365 * 86_400_000;

/** Customer names already on this team's tasks, most used first. */
async function knownAccounts(teams: string[], self: string): Promise<string[]> {
  const { meetings } = await listRecentMeetingsForTeams(teams, {
    fromUtc: new Date(Date.now() - YEAR_MS).toISOString(),
    toUtc: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    limit: 200,
  });
  const homes: TaskHome[] = [
    ...meetings.filter((m) => m.meetingId !== self && m.tasksExtractedAt).map((m) => `m.${m.meetingId}` as TaskHome),
    ...teams.map((t) => `s.${t}` as TaskHome),
  ];
  const counts = new Map<string, number>();
  for (const t of await listTasksOf(homes)) if (t.account) counts.set(t.account, (counts.get(t.account) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_KNOWN_ACCOUNTS).map(([a]) => a);
}

export const handler = async (event: { meetingId: string }): Promise<{ added: number; kept: number; removed: number } | void> => {
  const meeting = await getMeeting(event.meetingId);
  if (!meeting || meeting.status !== 'DONE' || !meeting.meetingId || !meeting.teamId) {
    console.log(`Skipping ${event.meetingId}: ${meeting ? meeting.status : 'missing'}`);
    return;
  }
  const turnsKey = meeting.reconciledKey ?? meeting.dialogueKey;
  if (!turnsKey && !meeting.noteKey) {
    console.log(`Skipping ${event.meetingId}: no note or transcript`);
    return;
  }

  const home = `m.${meeting.meetingId}` as TaskHome;
  try {
    const turns = turnsKey ? (await getJson<{ turns: DialogueTurn[] }>(turnsKey)).turns : [];
    const note = meeting.noteKey ? await getText(meeting.noteKey).catch(() => '') : '';
    const prompt = buildTaskPrompt(
      {
        title: meeting.titleOverride ?? meeting.title,
        startUtc: meeting.startUtc,
        knownAccounts: await knownAccounts(teamsOfMeeting(meeting), meeting.meetingId),
        teams: teamsOfMeeting(meeting),
      },
      note,
      transcriptLines(turns, meeting.speakerMap),
    );

    // One retry for a reply that is not the expected JSON; a second failure is real.
    let found;
    for (let attempt = 1; attempt <= 2 && !found; attempt++) {
      const res = await converseDetailed(prompt, MAX_TOKENS, { effort: 'low' });
      if (res.truncated) throw new Error('Task extraction hit the output limit');
      found = parseTasks(res.text);
      if (!found) console.warn(`Task reply was not JSON (attempt ${attempt})`);
    }
    if (!found) throw new Error('Task reply was not the expected JSON');

    const existing = await listTasksAt(home);
    const plan = planReplacement(existing, found.map((t) => normalizeTask(t, turns)));
    const now = new Date().toISOString();
    const added: TaskItem[] = plan.add.map((t) => {
      const taskId = ulid();
      return {
        pk: homePk(home),
        sk: taskSk(taskId),
        taskId,
        home,
        meetingId: meeting.meetingId,
        ...t,
        status: 'open',
        source: 'ai',
        createdAt: now,
        updatedAt: now,
      };
    });
    // New ones first, so a reader never sees the meeting with no tasks in between.
    for (const t of added) await putTask(t);
    await deleteTasks(plan.remove);

    const kept = existing.length - plan.remove.length;
    const stillThere = await updateMeeting(meeting.meetingId, {
      tasksStatus: 'DONE',
      tasksError: undefined,
      tasksExtractedAt: now,
      taskCount: kept + added.length,
    });
    if (!stillThere) {
      // Deleted while the model was working; the delete could not see these yet.
      await deleteTasks(await listTasksAt(home));
      console.log(`Meeting ${meeting.meetingId} was deleted during task extraction; its tasks are removed`);
      return;
    }
    console.log(`Tasks for ${meeting.meetingId}: ${added.length} added, ${kept} kept, ${plan.remove.length} replaced`);
    return { added: added.length, kept, removed: plan.remove.length };
  } catch (err) {
    const reason = (err as Error).message.slice(0, 300);
    console.error(`Task extraction failed for ${meeting.meetingId}: ${reason}`);
    await updateMeeting(meeting.meetingId, { tasksStatus: 'FAILED', tasksError: reason });
    throw err;
  }
};
