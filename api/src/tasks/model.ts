/**
 * Tasks: things someone in a meeting committed to, or was asked to, do.
 *
 * A task found in a meeting is stored under that meeting and is visible to whoever
 * may read the meeting, decided live; a task a person adds by hand is stored under
 * one of their teams (or 나만 보기). This file holds the shapes and the pure logic:
 * the extraction prompt, reading the model's reply, and deciding what a
 * re-extraction replaces. Storage is in store.ts.
 */
import * as z from 'zod';
import type { DialogueTurn } from '../lib/diarize';
import { locateQuote } from '../graph/extract';

export type TaskStatus = 'open' | 'done';
export type TaskSource = 'ai' | 'user';

/** Where a task lives: `m.<meetingId>` (found in a meeting) or `s.<team>` (added by hand). */
export type TaskHome = `m.${string}` | `s.${string}`;

export interface TaskItem {
  pk: string;
  sk: string;
  taskId: string;
  home: TaskHome;
  meetingId?: string;
  scope?: string;
  title: string;
  detail?: string;
  assignee?: string;
  /** YYYY-MM-DD, Korean calendar day. */
  dueDate?: string;
  /** The deadline as said in the meeting, e.g. "이번 주 금요일". */
  dueText?: string;
  /** The customer company the task is for; absent for internal work. */
  account?: string;
  /** The customer's game, service or project, e.g. 오딘 — not the company. */
  project?: string;
  status: TaskStatus;
  source: TaskSource;
  /** The transcript sentence the task came from, and where it was said. */
  quote?: string;
  atSec?: number;
  createdAt: string;
  updatedAt: string;
  /** Set when a person changed an AI task, so a re-extraction leaves it alone. */
  editedAt?: string;
  completedAt?: string;
  createdBy?: string;
}

export const TASK_LIMITS = { title: 200, detail: 4000, assignee: 100, account: 100, project: 100, dueText: 100 };
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar date in YYYY-MM-DD, or undefined. */
export function validDate(value: unknown): string | undefined {
  if (typeof value !== 'string' || !DATE.test(value)) return undefined;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value ? value : undefined;
}

const KST_MS = 9 * 3_600_000;
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

/** The meeting's day in Korea, with its weekday — what relative deadlines count from. */
export function meetingDay(startUtc: string): { date: string; weekday: string } {
  const d = new Date(Date.parse(startUtc) + KST_MS);
  return { date: d.toISOString().slice(0, 10), weekday: WEEKDAYS[d.getUTCDay()]! };
}

export interface ExtractionContext {
  title?: string;
  startUtc: string;
  /** Customer names already used on this team's tasks, so one customer keeps one spelling. */
  knownAccounts: string[];
  /** The teams the meeting is shared with; team names often name the customer. */
  teams?: string[];
}

export function buildTaskPrompt(ctx: ExtractionContext, note: string, transcript: string): string {
  const day = meetingDay(ctx.startUtc);
  const known = ctx.knownAccounts.length ? ctx.knownAccounts.map((a) => `- ${a}`).join('\n') : '(없음)';
  return `AWS 어카운트팀의 회의 기록에서 "해야 할 일"을 뽑아 할 일 목록에 넣습니다. 사람들이 이 목록을 보고 실제로 일을 하므로, 회의에서 누군가 하기로 했거나 해 달라고 요청받은 구체적인 일만 넣으세요. 논의만 한 주제, 이미 끝난 일, 막연한 희망은 넣지 않습니다. 같은 일을 두 번 넣지 마세요.

## 회의
- 제목: ${ctx.title ?? '(없음)'}
- 날짜: ${day.date} (${day.weekday}요일, 한국 시간)
- 공유된 팀: ${(ctx.teams ?? []).filter((t) => !t.startsWith('personal-')).join(', ') || '(나만 보기)'} — 팀 이름이 고객사 이름인 경우가 많지만 확인된 것은 아니다

## 각 할 일에 쓸 것
- title: 무엇을 할지, 동사로 끝나는 짧은 문장 (60자 이내). 예: "M8I 4XL 90대 AZ별 수량 공유"
- detail: 왜, 무엇을 기준으로 — 회의 맥락을 한두 문장. 없으면 생략
- assignee: 맡은 사람이나 조직의 이름만(예: "철수님", "계정팀", "고객사 인프라팀"). 회의에서 밝혀진 경우만 쓰고, 동사나 설명은 붙이지 않는다. spk_0 같은 화자 번호만 있으면 생략
- due: 기한을 YYYY-MM-DD로. 회의 날짜를 기준으로 "이번 주 금요일", "다음 주", "월말" 같은 말을 날짜로 바꾼다("다음 주"처럼 요일이 없으면 그 주 금요일). 기한이 없거나 "미정"이면 생략
- dueText: 기한을 회의에서 말한 그대로(예: "이번 주 금요일"). 없으면 생략
- account: 이 일이 어느 고객사(회사)를 위한 것인지. 회사 이름만 쓴다(예: 카카오게임즈, NSUS). 게임·서비스·프로젝트 이름(예: 오딘, 도깨비)은 account가 아니라 project에 쓴다. 회사 이름이 전사문에 직접 나오지 않아도 노트나 공유된 팀 이름으로 분명하면 그 회사로 쓴다. 아래 이미 쓰는 이름과 같은 회사면 그 표기를 그대로 쓴다(영문·한글 표기가 달라도 같은 회사면 기존 표기). 고객사와 무관한 내부 업무면 생략
- project: 그 고객사의 어느 게임·서비스·프로젝트에 관한 일인지(예: 오딘, 도깨비). 없거나 분명하지 않으면 생략
- quote: 그 일이 나온 전사문 문장을 그대로(30자 이상 권장, 고치지 말 것)

## 이미 쓰는 고객사 이름
${known}

## 출력
JSON 하나만. 설명 없이.
{"tasks":[{"title":"","detail":"","assignee":"","due":"","dueText":"","account":"","project":"","quote":""}]}
할 일이 없으면 {"tasks":[]}.

## 미팅노트
${note || '(없음)'}

## 전사문
${transcript}`;
}

const ExtractedTask = z.object({
  title: z.string().trim().min(2).max(TASK_LIMITS.title),
  detail: z.string().trim().max(TASK_LIMITS.detail).optional(),
  assignee: z.string().trim().max(TASK_LIMITS.assignee).optional(),
  due: z.string().trim().optional(),
  dueText: z.string().trim().max(TASK_LIMITS.dueText).optional(),
  account: z.string().trim().max(TASK_LIMITS.account).optional(),
  project: z.string().trim().max(TASK_LIMITS.project).optional(),
  quote: z.string().trim().max(600).optional(),
});
export type ExtractedTask = z.infer<typeof ExtractedTask>;

/** The model's reply as tasks; undefined when it is not the expected JSON. Bad items are skipped, not guessed. */
export function parseTasks(reply: string): ExtractedTask[] | undefined {
  const body = reply.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(body.slice(start, end + 1));
  } catch {
    return undefined;
  }
  const list = (raw as { tasks?: unknown }).tasks;
  if (!Array.isArray(list)) return undefined;
  const out: ExtractedTask[] = [];
  for (const item of list) {
    const parsed = ExtractedTask.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

const blankToUndefined = (s?: string) => (s && s.trim() && !/^(없음|미정|null|none|-)$/i.test(s.trim()) ? s.trim() : undefined);

/** Same text, ignoring spacing, punctuation and case — for "is this the same task". */
export const sameText = (a: string, b: string) =>
  a.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') === b.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** An extracted task as the fields of a stored one: blanks dropped, the date checked, the quote located. */
export function normalizeTask(t: ExtractedTask, turns: DialogueTurn[]) {
  const quote = blankToUndefined(t.quote);
  const atSec = quote ? locateQuote(quote, turns) : undefined;
  return {
    title: t.title.trim(),
    detail: blankToUndefined(t.detail),
    assignee: blankToUndefined(t.assignee),
    dueDate: validDate(t.due),
    dueText: blankToUndefined(t.dueText),
    account: blankToUndefined(t.account),
    project: blankToUndefined(t.project),
    // A quote the transcript does not contain is not evidence; it is dropped.
    ...(quote && atSec !== undefined ? { quote: quote.slice(0, 400), atSec: Math.round(atSec) } : {}),
  };
}

/**
 * What a re-extraction does with a meeting's existing tasks: AI tasks nobody has
 * touched are replaced; tasks a person edited, completed or added stay, and a new
 * task that is one of those is not added again. "Is one of those" means the same
 * transcript sentence, or failing that the same title: a person may well have
 * renamed the task, but not what was said.
 */
export function planReplacement<T extends { title: string; quote?: string }>(
  existing: TaskItem[],
  fresh: T[],
): { remove: TaskItem[]; add: T[] } {
  const untouched = (t: TaskItem) => t.source === 'ai' && !t.editedAt && t.status === 'open';
  const remove = existing.filter(untouched);
  const kept = existing.filter((t) => !untouched(t));
  const same = (a: { title: string; quote?: string }, b: { title: string; quote?: string }) =>
    (a.quote && b.quote && sameText(a.quote, b.quote)) || sameText(a.title, b.title);
  const add: T[] = [];
  for (const f of fresh) {
    if (kept.some((k) => same(k, f)) || add.some((a) => same(a, f))) continue;
    add.push(f);
  }
  return { remove, add };
}
