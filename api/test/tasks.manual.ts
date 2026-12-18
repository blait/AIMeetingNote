/**
 * The pure parts of tasks: reading the model's reply, cleaning a task, and what a
 * re-extraction replaces.
 *
 *   npx esbuild api/test/tasks.manual.ts --bundle --platform=node --format=cjs \
 *     --outfile=api/test/.tasks-test.cjs && node api/test/.tasks-test.cjs
 */
import { buildTaskPrompt, meetingDay, normalizeTask, parseTasks, planReplacement, sameText, validDate } from '../src/tasks/model';
import type { TaskItem } from '../src/tasks/model';
import { parseHome } from '../src/tasks/access';

let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  console.log(ok ? `PASS  ${name}` : `FAIL  ${name}`, ok ? '' : JSON.stringify(detail));
  if (!ok) failed++;
};

// --- dates
check('a real date is kept', validDate('2026-12-19') === '2026-12-19');
check('an impossible date is refused', validDate('2026-02-30') === undefined && validDate('12/19') === undefined && validDate(42) === undefined);
check('the meeting day is the Korean day', JSON.stringify(meetingDay('2026-12-17T16:30:00Z')) === JSON.stringify({ date: '2026-12-18', weekday: '금' }));
check('the prompt names the day it counts from', buildTaskPrompt({ startUtc: '2026-12-17T16:30:00Z', knownAccounts: ['카카오게임즈'] }, '', '').includes('2026-12-18 (금요일'));

// --- the reply
const reply = '```json\n' + JSON.stringify({
  tasks: [
    { title: 'M8I 수량 AZ별 공유', assignee: '철수님', due: '2026-12-19', dueText: '이번 주 금요일', account: '카카오게임즈', quote: '제가 금요일까지 AZ별로 수량 정리해서 드릴게요' },
    { title: '보안 메일 회신', assignee: 'spk_1', due: '미정', account: '없음', quote: '다른 말' },
    { title: 'x' },
    { nothing: true },
  ],
}) + '\n```';
const parsed = parseTasks(reply)!;
check('the reply parses through a code fence; bad items are skipped', parsed.length === 2, parsed);
check('a reply that is not JSON is undefined', parseTasks('할 일이 없습니다') === undefined && parseTasks('{"items": []}') === undefined);
check('no tasks is an empty list', parseTasks('{"tasks":[]}')?.length === 0);

const turns = [
  { speaker: 'spk_0', startSec: 312.4, text: '네 제가 금요일까지 AZ별로 수량 정리해서 드릴게요.' },
  { speaker: 'spk_1', startSec: 400, text: '보안 메일은 확인해 볼게요.' },
];
const a = normalizeTask(parsed[0]!, turns);
const b = normalizeTask(parsed[1]!, turns);
check('a found quote keeps its time', a.quote !== undefined && a.atSec === 312);
check('a quote not in the transcript is dropped', b.quote === undefined && b.atSec === undefined);
check('"미정" and "없음" become empty', b.dueDate === undefined && b.account === undefined);
check('the fields come through', a.dueDate === '2026-12-19' && a.account === '카카오게임즈' && a.assignee === '철수님' && a.dueText === '이번 주 금요일');

// --- re-extraction
const T = (title: string, extra: Partial<TaskItem>): TaskItem =>
  ({ pk: 'p', sk: `TASK#${title}`, taskId: title, home: 'm.x', title, status: 'open', source: 'ai', createdAt: '', updatedAt: '', ...extra }) as TaskItem;
const existing = [
  T('untouched', {}),
  T('edited by a person', { editedAt: '2026-12-18' }),
  T('done already', { status: 'done' }),
  T('added by hand', { source: 'user' }),
];
const plan = planReplacement(existing, [{ title: 'Edited by a person!' }, { title: 'brand new' }, { title: 'brand  new' }, { title: 'untouched' }]);
check('only untouched AI tasks are replaced', plan.remove.map((t) => t.title).join() === 'untouched', plan.remove.map((t) => t.title));
check('a new task matching one that stays is not added again', !plan.add.some((t) => sameText(t.title, 'edited by a person')));
check('duplicates within the reply collapse', plan.add.filter((t) => sameText(t.title, 'brand new')).length === 1, plan.add);
check('an untouched task found again is re-added fresh', plan.add.some((t) => t.title === 'untouched'));
const renamed = planReplacement([T('사람이 바꾼 제목', { editedAt: 'x', quote: '제가 금요일까지 정리해서 드릴게요' })],
  [{ title: '리포트 정리 후 공유', quote: '제가 금요일까지 정리해서 드릴게요.' }, { title: '다른 일', quote: '다른 문장입니다 여섯자 이상' }]);
check('a renamed task is recognised by its sentence, not added again', renamed.add.map((t) => t.title).join() === '다른 일', renamed.add);

// --- homes
check('meeting and scope homes parse', parseHome('m.01KTESTMEET1NG0000000000AA') === 'm.01KTESTMEET1NG0000000000AA' && parseHome('s.kakaogames') === 's.kakaogames' && parseHome('s.personal-1a2b3c4d-1111-2222-3333-444455556666') !== undefined);
check('anything else is refused', [ 'm.x', 's.', 's.UPPER', 's.../etc', 'x.kakaogames', 'm.01KTESTMEET1NG0000000000AA/..'].every((h) => parseHome(h) === undefined));

console.log(failed === 0 ? '\nAll task checks passed.' : `\n${failed} check(s) failed.`);
process.exitCode = failed === 0 ? 0 : 1;
